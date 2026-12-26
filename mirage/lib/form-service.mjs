import { throughForm, throughGridOrBasicForm } from './inactive-parent.mjs';
import { randomUUID } from 'node:crypto';
import {
  withNativeFormContactAssociation,
  currentContactParty,
  currentContactPartyRow,
  currentContactPartyDeepInsert,
} from './native-form-association.mjs';
import { approximateFormSchema, approximateAdvancedFormSchema } from './form-schema-fallback.mjs';
import { DataError, savedLinkRefusal } from './data.mjs';
import { dropdownLookupWithheld } from './dropdown-lookup-rights.mjs';
import { activityTables } from './portal-timeline.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { denied, deniedMessage, isCoveredBySecurity } from './dataverse-fls.mjs';
import { displayLabel } from './upsert-target.mjs';
import { portalField } from './importer.mjs';
import { formMetadataApplies } from './portal-field.mjs';
import { siteSetting } from './redirects.mjs';
import { validBlobContainer } from './storage-settings.mjs';
import {
  schemaFromFormXml,
  formLookupView,
  nativeControlKind,
  formChoiceField,
  acceptsFormChoice,
  rejectedFormChoices,
  nativeRangeMessage,
  nativeRangeBounds,
  nativeNumberFormatMessage,
  nativeDateOnly,
  dateFormatMessage,
  resolveFormRecord,
  shownLookupValue,
  formRichTextField,
} from './platform.mjs';
import { dateTimeBehavior, isDateOnlyField, parseDateValue } from './dataverse-values.mjs';
import { visitorTimeToUtc } from './portal-visitor-zone.mjs';
import { standardFields } from './dataverse-standard.mjs';
import {
  nativeFormActions,
  lookupViewContains,
  nativeFormActionAllowed,
  nativeFormActionApplies,
  nativeFormWorkflowId,
  NATIVE_STATE_ACTIONS,
  nativeActionStateValues,
  nativeCloseActivity,
  assertActionSource,
  stateValues as recordStateValues,
  invariantNow,
  pipelinePhaseWrites,
} from './native-form-actions.mjs';
import { isExactNumeric, decimalParts, compareNumeric, parseNumericLiteral } from './exact-numeric.mjs';
import { xmlEscapeAttribute } from './fetchxml-engine.mjs';
import { writeWebFormSessionRow } from './web-form-session-row.mjs';
import { postedLookupFetch, recordExistsFetch } from './form-read-messages.mjs';
import { clockFunction, systemClock } from './runtime-clock.mjs';
import {
  isPcfHiddenValue,
  nativeFieldAdmission,
  nativeFieldPostedValue,
  PcfFieldValueError,
} from './pcf-field-host.mjs';

// A column the Power Pages form host hands to a field component: code component style on the form metadata, an
// exported desktop binding and an admitted column type (lib/pcf-field-host.mjs).
const pcfFieldOf = (field, metadata) =>
  Boolean(
    field.codeComponent &&
    Number(portalField(metadata ?? {}, 'controlstyle')) === 756150001 &&
    nativeFieldAdmission(nativeControlKind(field), field.dataverseType).admitted,
  );
// The posted hidden input of a mounted field component (both transports mark it, lib/pcf-field-host.mjs) as the value
// the native control of its column would post. Only a mounted component field may post the marker, and a hidden
// component field posts nothing (the host renders no input for it); any other posted value is returned as is.
function pcfFieldValue(posted, fields, key) {
  const field = fields.find((candidate) => canonical(candidate.name) === canonical(key));
  if (field?.pcfField && field.hidden)
    fail(`Field '${key}' is not bound to this native form`, 403, 'FormFieldNotBound');
  if (!isPcfHiddenValue(posted)) return posted;
  if (!field?.pcfField)
    fail(`Field '${key}' is not a code component field of this native form`, 400, 'FormFieldInvalid');
  const behavior = field.dateTimeBehavior ?? field.behavior ?? (nativeDateOnly(field) ? 'DateOnly' : 'UserLocal');
  try {
    return nativeFieldPostedValue(posted.pcfHiddenValue, { control: nativeControlKind(field), behavior });
  } catch (error) {
    if (!(error instanceof PcfFieldValueError)) throw error;
    // The platform's save fails with HTTP 500 and saves nothing (captured, one load).
    return fail(`Field '${key}' posted a code component value the column cannot take`, 500, 'FormFieldValueMalformed');
  }
}

const canonical = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const fail = (message, status = 400, code = 'InvalidFormSubmission') => {
  throw new DataError(message, status, code);
};
const scalar = (value) => value?.id ?? value?.value ?? value;
const empty = (value) =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length);
const truthy = (value) => value === true || /^(true|1)$/i.test(String(value ?? ''));
const falsy = (value) => value === false || /^(false|0)$/i.test(String(value ?? ''));

// Required-field text uses lexical HTML handling, including
// unterminated comments falling back to an ordinary <...> span. Failed comment
// and tag searches are terminal: repeating opening delimiters cannot rescan the
// same suffix for every candidate. work (optional, { scanned }) counts the characters the searches pass over.
function richTextRequiredText(value, work = null) {
  const source = String(value ?? ''),
    parts = [];
  const find = (needle, from) => {
    const at = source.indexOf(needle, from);
    if (work) work.scanned += (at < 0 ? source.length : at + needle.length) - from;
    return at;
  };
  let cursor = 0,
    canCloseComment = true;
  while (cursor < source.length) {
    const opening = find('<', cursor);
    if (opening < 0) break;
    parts.push(source.slice(cursor, opening));
    if (canCloseComment && source.startsWith('<!--', opening)) {
      const closing = find('-->', opening + 4);
      if (closing >= 0) {
        cursor = closing + 3;
        continue;
      }
      canCloseComment = false;
    }
    const closing = find('>', opening + 1);
    if (closing < 0) {
      cursor = opening;
      break;
    }
    cursor = closing + 1;
  }
  parts.push(source.slice(cursor));
  return parts
    .join('')
    .replace(/&nbsp;|&#160;|&#xA0;/gi, ' ')
    .trim();
}

/** Server-resolved context for a rendered form; submitted controls cannot replace it. */
export function nativeFormSubmissionContext({
  kind,
  formId,
  entity,
  mode,
  recordId = null,
  stepId = null,
  sessionId = null,
  recordQueryName = 'id',
}) {
  if (
    !['entityform', 'webform'].includes(kind) ||
    typeof formId !== 'string' ||
    !formId ||
    typeof entity !== 'string' ||
    !entity
  )
    fail('Resolved native form context required');
  if (![100000000, 100000001, 100000002].includes(mode)) fail('Resolved native form mode required');
  for (const value of [recordId, stepId, sessionId])
    if (value != null && typeof value !== 'string') fail('Resolved native form reference must be textual');
  if (typeof recordQueryName !== 'string') fail('Resolved record query name must be textual');
  return Object.freeze({ kind, formId, entity, mode, recordId, stepId, sessionId, recordQueryName });
}

/**
 * A localized form label or message: plain text, or [{LCID, Value}] (PAC exports) in the
 * request's selected website language, else the website's default language, else the first
 * value. `language` is { lcid, defaultLcid }.
 */
export function formText(value, fallback = '', language = {}, onSelection = null) {
  if (value == null || value === '') {
    onSelection?.({ fallback: true });
    return fallback;
  }
  let rows = value;
  if (typeof value === 'string') {
    if (!/^\s*\[\s*\{/.test(value)) {
      onSelection?.({ fallback: false });
      return value;
    }
    try {
      rows = JSON.parse(value);
    } catch {
      onSelection?.({ fallback: false });
      return value;
    }
  }
  if (!Array.isArray(rows)) {
    onSelection?.({ fallback: false });
    return String(value);
  }
  const byLcid = (lcid) => (lcid ? rows.find((row) => Number(row?.LCID) === Number(lcid)) : undefined);
  const selected = byLcid(language?.lcid) ?? byLcid(language?.defaultLcid) ?? rows[0];
  onSelection?.({ lcid: Number(selected?.LCID), ordinal: rows.indexOf(selected), fallback: !selected?.Value });
  return selected?.Value || fallback;
}

/**
 * Enforce the selected form's CAPTCHA on either transport. Without a trusted local fixture, refuse the save. A refused
 * answer spends its challenge: `reissue` gives the JSON transport the next one ({ id, prompt }), which the refusal
 * carries in its captcha validation error, as a postback re-render draws a new challenge.
 */
export function validateFormCaptcha(action, component, identity, verify = null, reissue = null) {
  if (action !== 'submit' || !truthy(portalField(component ?? {}, 'captcharequired', false))) return;
  const signedIn = Boolean(identity?.contactId ?? identity?.id);
  if (signedIn && !truthy(portalField(component, 'showcaptchaforauthenticatedusers', false))) return;
  if (verify?.() === true) return;
  const code = 'CaptchaInvalid';
  const message = 'Captcha is incorrect, please re-enter captcha.';
  const challenge = reissue?.() ?? null;
  throw new DataError(message, 400, code, {
    validationErrors: [{ field: 'captcha', code, message, ...(challenge ? { challenge } : {}) }],
  });
}

// Basic/multistep form metadata control styles (mspp_entityformmetadata.mspp_controlstyle choices, Learn table reference).
const GEOLOCATION_STYLE = 100000002,
  CONSTANT_SUM_STYLE = 100000003,
  RANK_NO_TIES_STYLE = 100000004,
  MULTIPLE_CHOICE_STYLE = 100000007;

/** The survey control facts of one attribute metadata row: style, group, group bounds and group messages. */
function surveyFieldFacts(row, text) {
  if (!row) return {};
  const style = Number(portalField(row, 'controlstyle'));
  const bound = (name) => {
    const value = portalField(row, name);
    return value === undefined || value === null || value === '' || !Number.isFinite(Number(value))
      ? null
      : Number(value);
  };
  return {
    controlStyle: Number.isFinite(style) ? style : null,
    groupName: String(portalField(row, 'groupname') ?? ''),
    constantSum: { minimum: bound('constantsumminimumtotal'), maximum: bound('constantsummaximumtotal') },
    multipleChoice: {
      minimum: bound('minmultiplechoiceselectedcount'),
      maximum: bound('maxmultiplechoiceselectedcount'),
    },
    constantSumMessage: text(portalField(row, 'constantsumvalidationerrormessage'), ''),
    multipleChoiceMessage: text(portalField(row, 'multiplechoicevalidationerrormessage'), ''),
    rankOrderMessage: text(portalField(row, 'rankordernotiesvalidationerrormessage'), ''),
  };
}

const firstSet = (members, pick) => members.map(pick).find((value) => value !== null && value !== '') ?? null;
const surveyNumber = (value) => {
  const scalar = value?.value ?? value;
  return scalar === undefined || scalar === null || scalar === '' ? null : Number(scalar);
};
const surveyChosen = (value) =>
  value === true || value === 1 || /^(true|1)$/i.test(String(value?.value ?? value ?? ''));
function surveyRange(minimum, maximum) {
  if (minimum !== null && maximum !== null)
    return minimum === maximum ? String(minimum) : `between ${minimum} and ${maximum}`;
  return minimum === null ? `at most ${maximum}` : `at least ${minimum}`;
}

/** A constant sum group totals within its Constant Sum Minimum/Maximum Total. */
function constantSumError(members, valueOf) {
  const minimum = firstSet(members, (field) => field.constantSum.minimum),
    maximum = firstSet(members, (field) => field.constantSum.maximum);
  if (minimum === null && maximum === null) return null;
  const total = members.reduce((sum, field) => sum + (surveyNumber(valueOf(field)) || 0), 0);
  if ((minimum === null || total >= minimum) && (maximum === null || total <= maximum)) return null;
  return {
    field: members.at(-1).name,
    code: 'FormConstantSumInvalid',
    message:
      firstSet(members, (field) => field.constantSumMessage) ||
      `The total of ${members[0].groupName} must be ${surveyRange(minimum, maximum)}.`,
  };
}

/** A multiple choice group chooses between its Minimum Required and Max Selected Count of options. */
function multipleChoiceError(members, valueOf) {
  const minimum = firstSet(members, (field) => field.multipleChoice.minimum),
    maximum = firstSet(members, (field) => field.multipleChoice.maximum);
  if (minimum === null && maximum === null) return null;
  const chosen = members.filter((field) => surveyChosen(valueOf(field))).length;
  if ((minimum === null || chosen >= minimum) && (maximum === null || chosen <= maximum)) return null;
  return {
    field: members.at(-1).name,
    code: 'FormMultipleChoiceInvalid',
    message:
      firstSet(members, (field) => field.multipleChoiceMessage) ||
      // The platform's own text for too few choices is recorded (two runs); with a maximum it is this simulator's.
      (maximum === null
        ? `You must select at least ${minimum} options.`
        : `Select ${surveyRange(minimum, maximum)} options for ${members[0].groupName}.`),
  };
}

/**
 * A rank order scale without ties repeats no rank. Recorded (basic form, two runs): one line for each tied field, with
 * the message of its own metadata row or the platform's. An empty rank and a text that is no number tie with nothing.
 */
function rankTieErrors(members, valueOf) {
  const ranks = members.map((field) => surveyNumber(valueOf(field)));
  return members
    .filter((_, index) => ranks[index] !== null && ranks.indexOf(ranks[index]) !== ranks.lastIndexOf(ranks[index]))
    .map((field) => ({
      field: field.name,
      code: 'FormRankOrderTie',
      message:
        field.rankOrderMessage ||
        "Another response has already been ranked with the same value. Ties aren't permitted.",
    }));
}

/**
 * Server-side counterparts of the survey group validators (Learn: configure basic form metadata, Control style and
 * Validation). A group is the editable fields sharing a control style and Group Name; its bounds and message are the
 * first member's that sets them, and a group error names the last member, which carries the rendered group validator.
 */
function surveyGroupErrors(fields, valueOf) {
  const groups = new Map();
  for (const field of fields) {
    if (![CONSTANT_SUM_STYLE, RANK_NO_TIES_STYLE, MULTIPLE_CHOICE_STYLE].includes(field.controlStyle)) continue;
    if (!field.groupName || field.hidden || field.readOnly) continue;
    const key = `${field.controlStyle}:${field.groupName}`;
    groups.set(key, [...(groups.get(key) ?? []), field]);
  }
  return [...groups.values()].flatMap((members) => {
    if (members[0].controlStyle === CONSTANT_SUM_STYLE) return [constantSumError(members, valueOf) ?? []].flat();
    if (members[0].controlStyle === MULTIPLE_CHOICE_STYLE) return [multipleChoiceError(members, valueOf) ?? []].flat();
    return rankTieErrors(members, valueOf);
  });
}

/** The form setting limits new annotations together with the record's existing files. */
export function formAttachmentLimit(component) {
  const multiple = portalField(component, 'attachfileallowmultiple') ?? portalField(component, 'allowmultiplefiles');
  return truthy(multiple) ? Math.max(0, Number(portalField(component, 'maximumnooffiles')) || 5) : 1;
}

// The form counts the record's files as the system, not as the visitor: a visitor whose note permission allows create
// but not read (or reads only their own notes) would otherwise count none, get the whole file count again on every save
// and fail Attach File Required on a record that has one. Only the count leaves this function; the caller has read the
// record, and the rendered control states the same number as its remaining file count.
const SYSTEM_READ = Object.freeze({ admin: true });
// The activityparty row of Associate Current Portal User (Is Activity Party) is written by the system with its record.
const SYSTEM_PARTY_WRITE = Object.freeze({ admin: true });

/**
 * The record's notes that take an attach-file slot, counted by the system read; the visitor's identity does not narrow
 * it. Hosted session F2 (attach runs b/e, f/g, i/j, k/l): the portal counts every note regarding the record whose file
 * name does not end in `.azure.txt` (objectid, objecttypecode, filename NotLike '%.azure.txt'), so a note the visitor
 * cannot read, a text-only note without a file and an orphan staged note each take a slot. `exclude` leaves out the
 * staged notes a postback is saving, which are its new files rather than existing ones.
 */
export async function formAttachmentCount(readProvider, _identity, entity, recordId, { exclude = [] } = {}) {
  if (!recordId || typeof readProvider?.fetchXml !== 'function') return 0;
  const xml = `<fetch><entity name="annotation"><attribute name="annotationid"/><attribute name="filename"/><attribute name="objectid"/><attribute name="objecttypecode"/><filter type="and"><condition attribute="objectid" operator="eq" value="${xmlEscapeAttribute(canonical(recordId))}"/></filter></entity></fetch>`;
  const result = await readProvider.fetchXml(xml, SYSTEM_READ);
  const skipped = new Set(exclude.map(canonical));
  return (result.entities ?? result.value ?? []).filter((note) => {
    const regarding = canonical(note.objectid?.logical_name ?? note.objecttypecode?.value ?? note.objecttypecode);
    return (
      (!regarding || regarding === canonical(entity)) &&
      !String(note.filename ?? '')
        .toLowerCase()
        .endsWith('.azure.txt') &&
      !skipped.has(canonical(note.annotationid))
    );
  }).length;
}

/**
 * The basic form or advanced form step an attach-file upload names (InitializeFileUpload's formType and formId: the
 * basic form id, or the step id of a multistep form), with its table and the metadata that holds its attach-file
 * settings; null when it does not resolve or does not attach files.
 */
export function formAttachmentScope({ portal, schemas = {}, metadata = null, formType, formId }) {
  if (!formId) return null;
  const matches = (value) => Boolean(value) && canonical(value) === canonical(formId);
  if (String(formType ?? '').toLowerCase() === 'multistep') {
    for (const definition of portal?.advancedForms ?? []) {
      const schema = approximateAdvancedFormSchema({
        definition,
        portal,
        metadata,
        schema: schemas[definition.id] ?? schemas[definition.name],
      });
      const step = schema?.steps?.find((candidate) => matches(candidate.stepId));
      const component = step?.metadata ?? null;
      if (step?.entity && component && truthy(portalField(component, 'attachfile')))
        return { entity: step.entity, component, dataverse: formAttachmentInDataverse(portal, component) };
    }
    return null;
  }
  const definition = portal?.forms?.find((row) => matches(row.id));
  const component = definition?.metadata ?? null;
  const entity = (schemas[definition?.id] ?? schemas[definition?.name])?.entity ?? definition?.entityName;
  return entity && component && truthy(portalField(component, 'attachfile'))
    ? { entity, component, dataverse: formAttachmentInDataverse(portal, component) }
    : null;
}

/** True when the form stores its files in Dataverse notes: location 756150000, or no location and no cloud account. */
function formAttachmentInDataverse(portal, component) {
  const location = String(portalField(component, 'attachfilestoragelocation') ?? '').trim();
  if (location) return location === '756150000';
  return !String(siteSetting(portal, 'FileStorage/CloudStorageAccount') ?? '').trim();
}

/**
 * Whether the visitor may add notes to the record, which the attach-file control needs: AppendTo on the record and
 * annotation Create on a note regarding it. Recorded 2026-12-24, two runs, on an edit form: without AppendTo on the
 * record there is no control, without Append on the record there is. The same recording kept the control without Create
 * on the note permission; which right then shows it is not known, so Create stays required. Hosted session F2 state-0
 * re-run (attach runs s0g and s0h, annotation permission Read only): the form renders no attach-file control, Required
 * is not applied and the form saves with no file; with Create and Append (runs b/e, f/g, i/j, k/l and their state-0
 * repeats) the control renders. The captures do not separate Create from Append. A form without a record (an insert
 * form) keeps the control.
 */
export function formAttachmentAllowed(store, identity, entity, recordId) {
  if (!recordId || typeof store?.allowed !== 'function') return true;
  const mapping = store.resolveMapping(entity);
  const logical = mapping.logicalName;
  const record = store.findByKey?.(mapping, canonical(recordId), { readOnly: true });
  if (record && !store.allowed(entity, 'appendTo', record, identity ?? {})) return false;
  return store.allowed(
    'annotation',
    'create',
    { objectid: { id: canonical(recordId), logical_name: logical }, objecttypecode: logical },
    identity ?? {},
  );
}

/** The subject the portal gives an attach-file note: "Note created on <M/D/YYYY h:mm:ss AM> UTC by <name> [contact:<id>]". */
function attachmentNoteSubject(date, identity) {
  const fullname = identity?.fullname ?? identity?.name ?? '';
  const contactId = canonical(identity?.contactId ?? identity?.id);
  const stamp = date
    .toLocaleString('en-US', {
      timeZone: 'UTC',
      hour12: true,
      month: 'numeric',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    })
    .replace(',', '');
  const contact = contactId ? ` [contact:${contactId}]` : '';
  return `Note created on ${stamp} UTC by ${fullname}${contact}`;
}

// The activity party scope of a native form record create (withNativeFormContactAssociation): the current contact's party
// the store writes inside the create, `taken` called when it does; null without an association or for a deep insert.
function currentContactPartyScope(association, activityMapping, taken) {
  if (!association || association.deepInsert) return null;
  return {
    entity: association.entity,
    column: association.column,
    contactId: association.contactId,
    party: {
      mask: association.participationtypemask,
      mappings: {
        activityMapping,
        partyMapping: association.partyMapping,
        contactMapping: association.contactMapping,
      },
      taken,
    },
  };
}

/**
 * The note InitializeFileUpload creates on the regarding record before any byte arrives. Hosted session F2 (attach run
 * e, max1-none:one-file; the Create trace of runs a and b): subject as the form's notes, notetext the notes filter
 * alone, the regarding record, not private, not a document; the upload's file is written into it later.
 */
export function stagedAttachmentNote({ store, portal, entity, recordId, identity, now = new Date() }) {
  const mapping = store.resolveMapping(entity);
  const binding = Object.entries(store.resolveMapping('annotation').relationships ?? {}).find(
    ([, relation]) =>
      relation.many === false && relation.from === 'objectid' && relation.entity === canonical(mapping.logicalName),
  );
  return {
    subject: attachmentNoteSubject(now, identity),
    notetext: notesFilter(portal),
    objecttypecode: mapping.logicalName,
    isprivate: false,
    isdocument: false,
    ...(binding
      ? { [`${binding[0]}@odata.bind`]: `/${mapping.entitySet}(${canonical(recordId)})` }
      : { objectid: { id: canonical(recordId), logical_name: mapping.logicalName } }),
  };
}

/**
 * The form's limit a file breaks, as { code, message }, or null: Attach File Maximum Size (KB), then the accepted types.
 * The form save checks every file with it. The attach-file upload (server.mjs InitializeFileUpload) checks the declared
 * file before anything is staged or written, the type before the size.
 */
const formAttachmentFileProblem = (component, file, text) =>
  formAttachmentSizeProblem(component, file, text) ?? formAttachmentTypeProblem(component, file, text);

export function formAttachmentSizeProblem(component, { name, size }, text = formText) {
  const maxKb = Number(portalField(component, 'attachfilemaxsize')) || 0;
  if (maxKb && size > maxKb * 1024)
    return {
      code: 'FormAttachmentTooLarge',
      message: text(portalField(component, 'attachfilesizeerrormessage'), `${name} exceeds the maximum file size.`),
    };
  return null;
}

// With Restrict Files To Accept set, a file passes when its MIME type or its extension is one that the form accepts. The
// type */* accepts every file (recorded 2026-12-24, two runs).
export function formAttachmentTypeProblem(component, { name, type }, text = formText) {
  const accept = [
    portalField(component, 'attachfileaccept') ?? portalField(component, 'accept'),
    portalField(component, 'attachfileacceptextensions'),
  ]
    .filter(Boolean)
    .join(',');
  const restrict = truthy(portalField(component, 'attachfilerestrictaccept'));
  const accepted = accept.split(',').some((entry) => {
    const pattern = entry.trim().toLowerCase();
    if (!pattern) return false;
    if (pattern === '*/*') return true;
    if (pattern.startsWith('.')) return String(name).toLowerCase().endsWith(pattern);
    if (pattern.endsWith('/*'))
      return String(type ?? '')
        .toLowerCase()
        .startsWith(pattern.slice(0, -1));
    return String(type ?? '').toLowerCase() === pattern;
  });
  if (restrict && accept && !accepted)
    return {
      code: 'FormAttachmentType',
      message: text(
        portalField(component, 'attachfiletypeerrormessage'),
        `${name} is not of the file type(s) "${accept}".`,
      ),
    };
  return null;
}

// Whether the server refuses an empty required column, by control kind. The page's own validators check every kind first;
// a post reaches this rule only when page script removed them. Hosted captures cover every kind but a yes/no control
// without a value, which always posts one; it is refused, which is this simulator's choice. The platform saves a lookup
// chosen in a dialog, a file and an image column empty; a file and an image column have no client validator either.
const SAVED_EMPTY = new Set(['lookup', 'file', 'image']);
// A text of blanks is empty for the required validator (recorded for a multiline box; ASP.NET trims every text).
const blankText = (value) => typeof value === 'string' && !value.trim();
function refusesEmptyRequired(field) {
  const kind = nativeControlKind(field);
  return !SAVED_EMPTY.has(kind) || (kind === 'lookup' && field.lookupStyle === 'dropdown');
}

// The server takes a date only as a round-trip time with seven decimals, with or without a Z or an offset; 0 to 6, 8 and 9
// decimals and a bare date are refused in every kind of date column (recorded live 2026-12-22 and 2026-12-23, basic forms
// that insert and edit, and 2026-12-24, basic and multistep forms that insert, two equal runs each; 9 decimals on the
// basic form only). An offset gives the UTC time first. A DateOnly column then saves the
// date and a time-zone independent one the time. A user-local column reads that time, like one without a zone, as local
// time of the visitor's zone (portal-visitor-zone.mjs); only a Z is UTC there.
// Answers the value to save, or null for a refused text.
const ROUND_TRIP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}(Z|[+-]\d{2}:\d{2})?$/;
function postedDate(value, behavior, zone) {
  const text = ROUND_TRIP.exec(value);
  const parsed = text && parseDateValue(value);
  if (!parsed) return null;
  const ms = behavior === 'UserLocal' && text[1] !== 'Z' ? visitorTimeToUtc(parsed.ms, zone) : parsed.ms;
  // A zone can move a time beyond the years a date holds.
  const utc = /^(?!0000)(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(new Date(ms).toISOString());
  if (!utc) return null;
  return behavior === 'DateOnly' ? utc[1] : `${utc[1]}T${utc[2]}Z`;
}

function validateFormAttachmentCount({ count, existing, limit, required, component, text }) {
  const invalid = (code, message) => {
    throw new DataError(message, 400, code, { validationErrors: [{ field: 'AttachFile', code, message }] });
  };
  // Hosted session F2 (attach runs b/e, f/g, i/j, k/l, zero-files and zero-files-server): the record's existing notes do
  // not satisfy Required; a postback without a new file answers "<label> is a required field." with client validators
  // on and off.
  if (required && count === 0) {
    const label = text(portalField(component, 'attachfilelabel'), 'Attach a File');
    invalid(
      'FormAttachmentRequired',
      text(portalField(component, 'attachfilerequirederrormessage'), `${label} is a required field.`),
    );
  }
  const remaining = Math.max(0, limit - existing);
  if (count > remaining)
    invalid(
      'FormAttachmentTooMany',
      `You can upload a maximum of ${remaining} more file${remaining === 1 ? '' : 's'}.`,
    );
}

// ---- Advanced (multistep) form sessions
// Native Power Pages persists the step history in adx_webformsession, per signed-in user or
// anonymous visitor; unless Start New Session On Load, the user can leave and resume where they
// left off. Mirage stores progress in the same state as its records when a DataStore is supplied,
// and a signed-in contact's session is also its adx_webformsession row (web-form-session-row.mjs).
// The owner is the signed-in contact ("contact:<id>", resumed from any browser session of
// that contact) or the anonymous visitor of one browser session ("visitor:<id>", from a
// runtime cookie); a request with neither resumes nothing. A persisted contact session backed by its row is never
// removed, like the platform's rows; every other session (in memory, anonymous, or without a row) is bounded by `limit`.

/** The session owner of a request: the signed-in contact, else the anonymous browser visitor. */
export function webFormSessionOwner(identity, visitorId) {
  const contact = canonical(identity?.contactId ?? identity?.id);
  if (contact) return `contact:${contact}`;
  const visitor = canonical(visitorId);
  return visitor ? `visitor:${visitor}` : null;
}

/** The advanced form sessions of one runtime. */
export function createWebFormSessions({ limit = 1000, store = null } = {}) {
  const sessions = new Map();
  const savedSessions = () => (Array.isArray(store?.state.portalFormSessions) ? store.state.portalFormSessions : []);
  const get = (id) =>
    store
      ? structuredClone(savedSessions().find((session) => session.id === canonical(id)) ?? null)
      : (sessions.get(canonical(id)) ?? null);
  const list = (webformId, owner) => {
    if (!owner) return [];
    const values = store ? savedSessions() : [...sessions.values()];
    const matches = values
      .filter((session) => session.webformId === canonical(webformId) && session.owner === owner)
      .reverse();
    return store ? structuredClone(matches) : matches;
  };
  const checkCurrent = (session, singleRecord = false) => {
    if (!store || !session.owner) return;
    const saved = get(session.id);
    if (
      (saved?.revision ?? 0) !== session.revision ||
      (!saved &&
        list(session.webformId, session.owner).some(
          (candidate) =>
            (candidate.active && (!session.startNew || singleRecord)) || (candidate.completed && singleRecord),
        ))
    )
      fail('This multistep form session changed. Reload the page before continuing.', 409, 'FormSessionChanged');
  };
  return {
    get,
    /** The sessions of `owner` for one form, newest first. */
    list,
    create(webformId, owner, startNew = false) {
      const session = {
        id: randomUUID(),
        webformId: canonical(webformId),
        owner,
        history: [],
        current: null,
        active: true,
        completed: false,
        startNew,
        revision: 0,
      };
      if (!store) {
        sessions.set(session.id, session);
        if (sessions.size > limit) sessions.delete(sessions.keys().next().value);
      }
      return session;
    },
    checkCurrent,
    /** Persist a session change; with `row` facts a signed-in contact's adx_webformsession row follows it. */
    async stage(previous, progress, singleRecord, row = null) {
      if (!store || !previous.owner) return;
      const save = async () => {
        checkCurrent(previous, singleRecord);
        // A signed-in contact's session backed by its adx_webformsession row is kept, as the hosted platform keeps the
        // rows (hosted F2 runs e/f: no cleanup). Any other session (anonymous visitors, whose cookieless requests mint
        // new owners, and sessions without a row) has no evidence and stays bounded by `limit`, oldest first.
        const backed = row ? await writeWebFormSessionRow(store, previous, progress, row) : false;
        const saved = (store.state.portalFormSessions ??= []);
        const index = saved.findIndex((session) => session.id === progress.id);
        if (index >= 0) saved.splice(index, 1);
        // Only committed progress refreshes a session's place in the history.
        saved.push({ ...progress, revision: previous.revision + 1, ...(backed ? { rowBacked: true } : {}) });
        let bounded = 0;
        for (const session of saved) if (!session.rowBacked) bounded++;
        for (let at = 0; bounded > limit && at < saved.length;)
          if (saved[at].rowBacked) at++;
          else {
            saved.splice(at, 1);
            bounded--;
          }
      };
      if (store.inTransaction()) await save();
      else await store.transact(save, { incremental: true });
    },
    publish(previous, progress) {
      if (!store) Object.assign(sessions.get(previous.id) ?? previous, progress);
    },
    /** Forget every session (a data reset removes the adx_webformsession equivalents with the records). */
    clear: () => sessions.clear(),
  };
}
// Direct library callers that pass no runtime sessions share these.
const librarySessions = createWebFormSessions();

/**
 * The session of `owner` for a form: the one named by `sessionId`, else (unless `startNew`)
 * the owner's latest active session, else a new one when `create`.
 */
export function webFormSession({
  webformId,
  owner,
  identity,
  sessionId,
  startNew = false,
  create = false,
  sessions = librarySessions,
}) {
  owner ??= webFormSessionOwner(identity);
  if (sessionId) {
    const session = sessions.get(sessionId);
    if (session?.webformId === canonical(webformId) && session.owner === owner && session.active) return session;
  }
  if (!startNew) {
    const resumed = sessions.list(webformId, owner).find((session) => session.active);
    if (resumed) return resumed;
  }
  return create ? sessions.create(webformId, owner, startNew) : null;
}

/**
 * The steps a session accepts: its current step and the steps it already saved (Previous
 * returns to them); a session without progress accepts only the start step. Other steps,
 * and condition and redirect steps, are reached only through the session's own routing.
 */
function sessionSteps(session, initialStepId) {
  const steps = new Set();
  if (session?.current) steps.add(canonical(session.current));
  for (const entry of session?.history ?? []) steps.add(canonical(entry.stepId));
  if (!steps.size) steps.add(canonical(initialStepId));
  return steps;
}

// The platform documents this default for Edit Expired Message; Edit Not Permitted Message has
// no documented default, so the same completion message stands in for an unset one.
const COMPLETED_MESSAGE = 'You have already completed a submission. Thank you!';
const signedInForForm = (identity) => Boolean(canonical(identity?.contactId ?? identity?.id));
const singleRecordForm = (form, identity) =>
  signedInForForm(identity) && falsy(portalField(form ?? {}, 'multiplerecordsperuserpermitted'));

/**
 * Form-level access of an advanced form:
 * - Authentication Required: an anonymous visitor is sent to sign in ({ signIn: true }).
 * - Multiple Records Per User Permitted = No: a signed-in user who completed the form
 *   continues that submission ({ session }, its saved steps edit their records again) when
 *   Edit Existing Record Permitted and the record does not match Edit Expired State Code and
 *   Status Reason; otherwise the form shows Edit Not Permitted or Edit Expired Message
 *   ({ message, code }) instead of accepting another submission.
 * Returns null when neither setting applies.
 */
export async function advancedFormAccess({
  definition,
  identity,
  owner,
  sessions = librarySessions,
  initialStepId,
  readRecord,
  language = {},
}) {
  const form = definition?.metadata ?? {};
  const signedIn = signedInForForm(identity);
  if (truthy(portalField(form, 'authenticationrequired')) && !signedIn)
    return { signIn: true, code: 'FormAuthenticationRequired' };
  if (!singleRecordForm(form, identity)) return null;
  owner ??= webFormSessionOwner(identity);
  const previous = sessions.list(definition.id, owner).find((session) => session.completed);
  if (!previous) return null;
  const message = (name) => formText(portalField(form, name), '', language) || COMPLETED_MESSAGE;
  if (falsy(portalField(form, 'editexistingrecordpermitted')))
    return { message: message('editnotpermittedmessage'), code: 'FormEditNotPermitted' };
  const saved = previous.history.find((entry) => entry.recordId);
  const stateCode = portalField(form, 'editexpiredstatecode'),
    statusCode = portalField(form, 'editexpiredstatuscode');
  if (saved && readRecord && stateCode != null && stateCode !== '' && statusCode != null && statusCode !== '') {
    const record = await readRecord(saved.entity, saved.recordId);
    const code = (value) => Number(value && typeof value === 'object' ? value.value : value);
    if (record && code(record.statecode) === Number(stateCode) && code(record.statuscode) === Number(statusCode))
      return { message: message('editexpiredmessage'), code: 'FormEditExpired' };
  }
  return { session: { ...previous, active: true, completed: false, current: canonical(initialStepId) } };
}
export function sessionRecord(session, stepId) {
  return session?.history.find((entry) => canonical(entry.stepId) === canonical(stepId))?.recordId ?? null;
}
/** The record of the step saved before `stepId` (or the latest saved step) in this session. */
export function previousSessionRecord(session, stepId) {
  const history = session?.history ?? [];
  const index = history.findIndex((entry) => canonical(entry.stepId) === canonical(stepId));
  const earlier = index >= 0 ? history.slice(0, index) : history;
  return [...earlier].reverse().find((entry) => entry.recordId)?.recordId ?? null;
}

// ---- Multistep condition expressions: "attr = value & (other != 2 | !flag)".

export function evaluateStepCondition(expression, record) {
  const tokens = [];
  const ranges = [];
  const source = String(expression ?? '');
  const pattern = /\s*([()&|]|!(?!=)|==?\*?|!=\*?|~=|>=|<=|[=><]|'[^']*'|"[^"]*"|[^\s()&|!=<>~]+)/y; // NOSONAR: regex kept: a rewrite would change matches or captures
  let match;
  while ((match = pattern.exec(source))) {
    tokens.push(match[1]);
    ranges.push({ start: match.index + match[0].length - match[1].length, end: match.index + match[0].length });
  }
  if (tokens.join('').replace(/\s/g, '') !== source.replace(/\s/g, ''))
    fail('Unsupported multistep condition expression', 501, 'ADVANCEDFORM_CONDITION_UNSUPPORTED');
  let index = 0;
  const peek = () => tokens[index];
  const literal = (text) => {
    if (/^(['"]).*\1$/.test(text)) return text.slice(1, -1);
    if (/^null$/i.test(text)) return null;
    if (/^(true|false)$/i.test(text)) return /^true$/i.test(text);
    if (/^-?\d+(\.\d+)?$/.test(text)) return parseNumericLiteral(text);
    return text;
  };
  const readLiteral = () => {
    const first = index;
    const token = tokens[index];
    if (token == null || /^(?:\(|\)|&|\||!|==\*|=\*|!=\*|~=|==|!=|>=|<=|=|>|<)$/.test(token))
      fail('Multistep condition requires a comparison value', 501, 'ADVANCEDFORM_CONDITION_UNSUPPORTED');
    index++;
    if (/^['"]/.test(token) && !/^(['"]).*\1$/.test(token))
      fail('Multistep condition has an unterminated quoted value', 501, 'ADVANCEDFORM_CONDITION_UNSUPPORTED');
    if (/^(['"]).*\1$/.test(token)) return literal(token);
    while (index < tokens.length && !/^(?:\(|\)|&|\||!|==\*|=\*|!=\*|~=|==|!=|>=|<=|=|>|<)$/.test(tokens[index])) {
      // A quoted literal cannot be extended by adjoining unquoted tokens.
      if (/^['"]/.test(tokens[index]))
        fail('Multistep condition mixes quoted and unquoted values', 501, 'ADVANCEDFORM_CONDITION_UNSUPPORTED');
      index++;
    }
    return literal(source.slice(ranges[first].start, ranges[index - 1].end));
  };
  const value = (name) => {
    const raw = record?.[name];
    if (isExactNumeric(raw)) return raw;
    const scalar = raw && typeof raw === 'object' ? (raw.id ?? raw.value) : raw;
    return scalar;
  };
  const compare = (left, operator, right) => {
    const numericRight = typeof right === 'number' || isExactNumeric(right);
    if (numericRight && ['=', '==', '!=', '>', '<', '>=', '<='].includes(operator))
      // Keep saved Int64/Decimal digits and numeric literal digits out of
      // Number(). Numeric-string/boolean coercion still applies;
      // an empty/null value still does not equal the numeric literal zero.
      return compareNumericCondition(left, operator, right);
    const scalarLeft = isExactNumeric(left) ? left.value : left;
    const scalarRight = isExactNumeric(right) ? right.value : right;
    let a = scalarLeft;
    if (typeof scalarRight === 'number' && scalarLeft != null && scalarLeft !== '') a = Number(scalarLeft);
    else if (typeof scalarRight === 'boolean') a = truthy(scalarLeft);
    return compareScalarCondition(a, operator, scalarRight);
  };
  const primary = () => {
    const token = tokens[index++];
    if (token === '(') {
      const result = or();
      if (tokens[index++] !== ')') fail('Unbalanced multistep condition', 501, 'ADVANCEDFORM_CONDITION_UNSUPPORTED');
      return result;
    }
    if (token === '!') return !primary();
    if (!/^[a-z_]\w*$/i.test(token ?? ''))
      fail('Multistep condition requires an attribute name', 501, 'ADVANCEDFORM_CONDITION_UNSUPPORTED');
    const operator = peek();
    if (!/^(==\*|=\*|!=\*|~=|==|!=|>=|<=|=|>|<)$/.test(operator ?? '')) {
      const raw = value(token);
      return truthy(isExactNumeric(raw) ? raw.value : raw);
    }
    index++;
    return compare(value(token), operator, readLiteral());
  };
  const and = () => {
    let result = primary();
    while (peek() === '&') {
      index++;
      result = primary() && result;
    }
    return result;
  };
  const or = () => {
    let result = and();
    while (peek() === '|') {
      index++;
      result = and() || result;
    }
    return result;
  };
  const result = or();
  if (index !== tokens.length)
    fail('Unsupported multistep condition expression', 501, 'ADVANCEDFORM_CONDITION_UNSUPPORTED');
  return Boolean(result);
}

function appendRedirectQuery(target, query) {
  target.search += `${target.search ? '&' : '?'}${query}`;
}

function appendQueryParameters(target, parameters) {
  for (const [key, value] of parameters) appendRedirectQuery(target, new URLSearchParams([[key, value]]).toString());
}

function appendRecordAttribute(target, parameter, record, attribute) {
  const raw = record[attribute];
  const value = raw && typeof raw === 'object' ? (raw.id ?? raw.value) : raw;
  if (value == null) return;
  appendRedirectQuery(
    target,
    new URLSearchParams([
      [
        parameter,
        canonical(value) === String(value).toLowerCase() && /^[0-9a-f-]{36}$/i.test(String(value))
          ? canonical(value)
          : String(value),
      ],
    ]).toString(),
  );
}

function compareNumericCondition(left, operator, right) {
  let numericLeft = left;
  if (!isExactNumeric(left))
    numericLeft =
      typeof left === 'string' && /^\s*[+-]?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?\s*$/.test(left) ? left.trim() : Number(left);
  const order = compareNumeric(numericLeft, right);
  const equal = left != null && left !== '' && order === 0;
  switch (operator) {
    case '=':
    case '==':
      return equal;
    case '!=':
      return !equal;
    case '>':
      return order > 0;
    case '<':
      return order < 0;
    case '>=':
      return order >= 0;
    case '<=':
      return order <= 0;
  }
}

// Linear glob match: the first and last segments anchor the value, and each middle
// segment is found from the end of the previous one, so no wildcard backtracks.
function conditionLike(text, patternText) {
  const value = String(text ?? '').toLowerCase();
  const segments = String(patternText).toLowerCase().split(/[*%]/);
  if (segments.length === 1) return value === segments[0];
  const first = segments[0];
  const last = segments.at(-1) ?? '';
  if (value.length < first.length + last.length || !value.startsWith(first) || !value.endsWith(last)) return false;
  const end = value.length - last.length;
  let cursor = first.length;
  for (const segment of segments.slice(1, -1)) {
    const found = value.indexOf(segment, cursor);
    if (found < 0 || found + segment.length > end) return false;
    cursor = found + segment.length;
  }
  return true;
}

function compareScalarCondition(a, operator, right) {
  switch (operator) {
    case '=':
    case '==':
      if (right === null) return a == null || a === '';
      if (typeof right === 'string' && /\*/.test(right)) return conditionLike(a, right);
      return String(a ?? '').toLowerCase() === String(right ?? '').toLowerCase();
    case '!=':
      return right === null
        ? !(a == null || a === '')
        : String(a ?? '').toLowerCase() !== String(right ?? '').toLowerCase();
    case '=*':
    case '==*':
    case '~=':
      return conditionLike(a, right);
    case '!=*':
      return !conditionLike(a, right);
    case '>':
      return a > right;
    case '<':
      return a < right;
    case '>=':
      return a >= right;
    case '<=':
      return a <= right;
    default:
      return fail(`Unsupported condition operator ${operator}`, 501, 'ADVANCEDFORM_CONDITION_UNSUPPORTED');
  }
}

/** A missing exported name produces the native bare record identifier query. */
export function appendRedirectRecordId(target, name, recordId) {
  const value = canonical(recordId);
  appendRedirectQuery(target, name ? new URLSearchParams([[name, value]]).toString() : encodeURIComponent(value));
}

/** Native redirect composition (adx_redirect* and appended query strings). */
export function redirectTarget(settings, { portal, recordId, record, requestUrl }) {
  const origin = new URL(requestUrl ?? 'http://localhost/');
  const configured = portalField(settings, 'redirecturl');
  let target;
  if (configured)
    target = new URL(
      /^https?:/i.test(configured) || String(configured).startsWith('/') ? configured : `https://${configured}`,
      origin,
    );
  else {
    const pageId = canonical(portalField(settings, 'redirectwebpage'));
    const page = pageId ? portal.pages.find((candidate) => canonical(candidate.id) === pageId) : null;
    if (!page) return null;
    target = new URL(page.url, origin);
  }
  if (truthy(portalField(settings, 'redirecturlappendentityidquerystring')) && recordId)
    appendRedirectRecordId(target, portalField(settings, 'redirecturlquerystringname'), recordId);
  if (truthy(portalField(settings, 'appendquerystring'))) appendQueryParameters(target, origin.searchParams);
  const custom = portalField(settings, 'redirecturlcustomquerystring');
  if (custom) appendQueryParameters(target, new URLSearchParams(String(custom).replace(/^\?/, '')));
  const parameter = portalField(settings, 'redirecturlquerystringattributeparamname');
  const attribute = portalField(settings, 'redirecturlquerystringattribute');
  if (parameter && attribute && record) appendRecordAttribute(target, parameter, record, attribute);
  return target.origin === origin.origin ? target.pathname + target.search + target.hash : target.href;
}

/**
 * A multistep step by id: the imported layout step, or a condition/redirect
 * step synthesized from the exported adx_webformstep record.
 */
function advancedFormStep(portal, formSchema, stepId) {
  const id = canonical(stepId);
  if (!id) return null;
  const record = (portal.records ?? []).find((row) => row.kind === 'advancedformstep' && canonical(row.id) === id);
  const type = record ? Number(portalField(record, 'type') ?? 100000001) : null;
  const imported = (formSchema?.steps ?? []).find((step) => canonical(step.stepId) === id);
  if (imported) return { ...imported, metadata: imported.metadata ?? record ?? {} };
  if (!record) return null;
  if (type === 100000000)
    return {
      stepId: id,
      type: 'condition',
      condition: portalField(record, 'condition'),
      nextStepId: canonical(portalField(record, 'nextstep')),
      conditionDefaultNextStepId: canonical(portalField(record, 'conditiondefaultnextstep')),
      metadata: record,
    };
  if (type === 100000003) return { stepId: id, type: 'redirect', metadata: record };
  return null;
}

/** Missing referenced steps are incomplete local configuration, not terminal success. */
function requiredAdvancedFormStep(portal, schema, id) {
  if (!canonical(id)) return null;
  const step = advancedFormStep(portal, schema, id);
  if (!step) fail(`Referenced multistep '${id}' has no resolved local step`, 501, 'FormStepUnresolved');
  return step;
}

/** Previous starts a new forward path from the reopened step, omitting its former successors. */
function checkForwardFormStep(session, current, next) {
  if (!next || next.type === 'condition' || next.type === 'redirect') return;
  const currentId = canonical(current.stepId);
  const nextId = canonical(next.stepId);
  const currentIndex = session.history.findIndex((entry) => canonical(entry.stepId) === currentId);
  const visited = currentIndex < 0 ? session.history : session.history.slice(0, currentIndex);
  if (nextId === currentId || visited.some((entry) => canonical(entry.stepId) === nextId))
    fail(`Multistep form step '${next.stepId}' was already used in this path.`, 400, 'FormStepReused');
}

function previousConditionStep(component, previous, history) {
  const sourceStep = canonical(portalField(component, 'entitysourcestep'));
  const previousStep = canonical(previous.stepId);
  if (!sourceStep || sourceStep === previousStep) return previous;
  const index = history.findIndex((entry) => canonical(entry.stepId) === previousStep);
  const pathToPrevious = index < 0 ? history : history.slice(0, index);
  return pathToPrevious.find((entry) => canonical(entry.stepId) === sourceStep);
}

async function conditionRecord(step, previous, { definition, query, readProvider, store, identity, session }) {
  const component = step.metadata ?? {};
  const sourceType = Number(portalField(component, 'entitysourcetype') ?? 100000003);
  let entity = canonical(step.entity ?? portalField(component, 'targetentitylogicalname'));
  let id;
  if (sourceType === 100000003) {
    const source = previousConditionStep(component, previous, session.history);
    const sourceEntity = canonical(source?.entity);
    entity ||= sourceEntity;
    if (source === previous && entity === sourceEntity) return previous.record;
    id = entity === sourceEntity ? source?.recordId : undefined;
  } else if ([100000001, 100000002, 100000004].includes(sourceType)) {
    entity ||= canonical(previous.entity);
    ({ id } = await resolveFormRecord({
      kind: 'webform',
      definition,
      schema: { ...step, entity, mode: 100000002 },
      context: { request: { params: query } },
      readProvider,
      store,
      identity,
    }));
  } else {
    fail('The multistep condition record source is unsupported.', 501, 'FormConditionSourceUnsupported');
  }
  if (id && entity) {
    if (canonical(id) === canonical(previous.recordId) && entity === canonical(previous.entity)) return previous.record;
    const record = await readProvider.get(entity, id, identity);
    if (record) return record;
  }
  return fail(
    'The record source for the multistep condition could not be resolved.',
    404,
    'FormConditionSourceMissing',
  );
}

async function nextAdvancedFormStep(portal, schema, id, previous, context) {
  let next = requiredAdvancedFormStep(portal, schema, id);
  const visited = new Set();
  while (next?.type === 'condition') {
    if (visited.has(canonical(next.stepId)))
      fail(
        'Conditional multistep routing repeats a step without reaching a load or redirect step',
        501,
        'FormConditionCycle',
      );
    visited.add(canonical(next.stepId));
    const passed = evaluateStepCondition(next.condition, await conditionRecord(next, previous, context));
    next = requiredAdvancedFormStep(portal, schema, passed ? next.nextStepId : next.conditionDefaultNextStepId);
  }
  return next;
}

/** Redirect step settings: the exported adx_webformstep, else an explicit schema step. */
function redirectSettings(step) {
  if (step.metadata && Object.keys(step.metadata).length) return step.metadata;
  return {
    adx_redirecturl: step.redirectUrl,
    adx_redirectwebpage: step.redirectWebPageId,
    adx_redirecturlappendentityidquerystring: step.appendRecordId,
    adx_redirecturlquerystringname: step.recordQueryName,
  };
}

/** Record a submitted (or viewed read-only) step in the session and return the step's outcome. */
function advanceSession(session, schema, next, savedId, savedRecord, { portal, pageUrl, startNew, text }) {
  const entryIndex = session.history.findIndex((entry) => canonical(entry.stepId) === canonical(schema.stepId));
  const entry = { stepId: schema.stepId, recordId: savedId, entity: schema.entity };
  if (entryIndex >= 0) session.history.splice(entryIndex, session.history.length - entryIndex, entry);
  else session.history.push(entry);
  if (next && next.type !== 'redirect') {
    session.current = next.stepId;
    return { type: 'step', url: nextStepUrl(next.stepId, session, pageUrl, startNew) };
  }
  session.active = false;
  session.completed = true;
  const redirect =
    next?.type === 'redirect'
      ? redirectTarget(redirectSettings(next), { portal, recordId: savedId, record: savedRecord, requestUrl: pageUrl })
      : null;
  return redirect
    ? { type: 'redirect', url: redirect }
    : {
        type: 'message',
        message: text(portalField(schema.metadata ?? {}, 'successmessage'), 'Submission completed successfully.'),
        hideForm: portalField(schema.metadata ?? {}, 'hideformonsuccess') !== false,
      };
}

async function stageFormProgress(sessions, session, schema, next, savedId, savedRecord, response) {
  const progress = { ...session, history: [...session.history] };
  const outcome = advanceSession(progress, schema, next, savedId, savedRecord, response);
  await sessions.stage?.(session, progress, response.singleRecord, response.sessionRow ?? null);
  return { progress, outcome };
}

async function withFormCloudUploads(storage, uploads, write, diagnostic) {
  const attempted = [];
  try {
    for (const upload of uploads) {
      // A provider can write the object and then fail to acknowledge it.
      attempted.push(upload.key);
      await storage.put(upload.key, Buffer.from(upload.content, 'base64'), { contentType: upload.type });
    }
    return await write();
  } catch (error) {
    for (const key of attempted)
      try {
        await storage.delete(key);
      } catch {
        diagnostic({
          code: 'FORM_ATTACHMENT_CLEANUP_FAILED',
          severity: 'warning',
          message: 'A cloud attachment from an unsuccessful form save could not be removed.',
        });
      }
    throw error;
  }
}

function nextStepUrl(stepId, session, requestUrl, startNew) {
  const target = new URL(requestUrl ?? 'http://localhost/');
  target.searchParams.set('stepid', stepId);
  if (startNew) target.searchParams.set('sessionid', session.id);
  else target.searchParams.delete('sessionid');
  return target.pathname + target.search;
}

/**
 * Run `work(operations)` as one unit of writes: the provider's transaction(work) when it has
 * one (the runtime: its local store, or the live bridge with compensation), a DataStore's
 * transact over its record operations, else the provider's own operations in sequence.
 */
async function writeUnit(provider, work) {
  try {
    if (typeof provider.transaction === 'function') return await provider.transaction(work);
    if (typeof provider.transact === 'function' && typeof provider.createRecord === 'function')
      return await provider.transact(() => work(portalRecordWrites(provider, { portalRequest: true })), {
        incremental: true,
      });
    return await work(provider);
  } catch (cause) {
    // Only failures inside the atomic write become error postbacks.
    throw failedSave(cause);
  }
}

function failedSave(cause) {
  if (cause && typeof cause === 'object') cause.nativeFormWriteFailure = true;
  return cause;
}

/**
 * The record an update save reads, as the hosted form reads it (form-read-messages.mjs): a RetrieveMultiple naming only
 * the record id, then, for a multistep step, the Retrieve of the record. A basic form's values travel with the page, so
 * its current values are read without read steps. The record, its absence and its permission refusal are the Retrieve's
 * (read steps can observe the hosted reads; the values Mirage validates against stay the record's own).
 */
async function formSaveRecord(kind, readProvider, entity, mapping, recordId, identity) {
  // A provider that does not run the portal read pipeline (a library caller's own reader) reads the record once.
  if (readProvider.sendsFormReadMessages !== true) return readProvider.get(entity, recordId, identity);
  await readProvider.fetchXml(recordExistsFetch(entity, mapping.idColumn, recordId), identity);
  return kind === 'webform'
    ? readProvider.get(entity, recordId, identity)
    : readProvider.get(entity, recordId, identity, { skipPluginRead: true });
}

const APPROPRIATE_PERMISSIONS = "You don't have the appropriate permissions.";
const EVENT_VALIDATION = 'Invalid postback or callback argument. Event validation is enabled.';
/**
 * A Dynamics 365 message action (Calculate Value, Create Order, Create Invoice, Generate Quote): the legacy service
 * checks Update on the record and Create on the new record's table, then runs the messages in order, each as its own
 * Dataverse operation of the site's application user.
 */
export async function runFormMessageAction({
  action,
  spec,
  configured,
  schema,
  mapping,
  recordId,
  current,
  store,
  identity,
  readProvider,
  available,
  website,
  ensureActionSource,
  runFormMessage,
  writeProvider,
  hostChange,
  now,
}) {
  if (typeof runFormMessage !== 'function')
    fail('This action needs the local Dataverse organization.', 501, 'FormActionMessageUnavailable');
  if (store.allowed && !store.allowed(schema.entity, 'update', current, identity))
    fail(APPROPRIATE_PERMISSIONS, 403, 'FormActionNotEnabled');
  for (const table of [spec.creates ?? []].flat())
    if (store.allowed && !store.allowed(table, 'create', {}, identity))
      fail(APPROPRIATE_PERMISSIONS, 403, 'FormActionNotEnabled');
  ensureActionSource?.();
  const applies = await nativeFormActionApplies(configured, {
    entity: schema.entity,
    idColumn: mapping.idColumn,
    recordId,
    readProvider,
    identity,
    available,
    context: { website },
  });
  if (!applies) fail('This action is unavailable for the selected record.', 403, 'FormActionNotEnabled');
  assertActionSource(action, store.get?.(schema.entity, recordId, { admin: true }) ?? current);
  const steps = spec.messages({
    recordId: canonical(recordId),
    state: Number(current.statecode?.value ?? current.statecode ?? 0),
    subject: `${spec.subject ?? ''}${invariantNow(now)}`,
    currencyId: spec.currency ? legacyPortalCurrency(store) : null,
  });
  // The source is checked once before the first message: the legacy service runs the messages as separate operations.
  ensureActionSource?.();
  for (const step of steps) {
    if (step.update) {
      await hostChange(() =>
        writeUnit(writeProvider, (operations) =>
          operations.update(schema.entity, recordId, step.update, { ...identity, admin: true }),
        ),
      );
      continue;
    }
    const answer = await runFormMessage({ method: step.method, url: step.url, payload: step.payload, identity });
    if (answer.status >= 400)
      fail(answer.body?.error?.message ?? `${action} failed.`, answer.status, 'FormActionMessageFailed');
  }
}

// The legacy CoreDataAdapter.QualifyLead currency: the one named "US Dollar", else the first transaction currency.
function legacyPortalCurrency(store) {
  let rows;
  try {
    rows = store.tableRows?.('transactioncurrency') ?? [];
  } catch {
    rows = []; // no transactioncurrency table
  }
  const currency = rows.find((row) => row.currencyname === 'US Dollar') ?? rows[0];
  return currency?.transactioncurrencyid ? canonical(currency.transactioncurrencyid) : null;
}

// ActivityPointerState: Open 0 and Scheduled 3 are open; Canceled is 2.
const OPEN_ACTIVITY_STATES = new Set([0, 3]);
/** The open and scheduled activities regarding the record, each with its Canceled state and default status. */
export function openRegardingActivities(store, entity, recordId, metadata) {
  const id = canonical(recordId);
  const activities = [];
  for (const mapping of activityTables(store)) {
    const table = mapping.logicalName;
    for (const row of store.tableRows?.(table) ?? []) {
      const regarding = row.regardingobjectid ?? row._regardingobjectid_value;
      if (canonical(regarding?.id ?? regarding) !== id) continue;
      if (!OPEN_ACTIVITY_STATES.has(Number(row.statecode?.value ?? row.statecode ?? 0))) continue;
      const values = recordStateValues(table, 2, null, { metadata, store });
      if (!values)
        fail(`Canceling the case requires the ${table} Canceled state metadata`, 501, 'FormActionStateUnresolved');
      activities.push({ table, id: canonical(row[mapping.idColumn ?? 'activityid']), values });
    }
  }
  return activities;
}

function stateActionMessage(action, spec) {
  if (spec.message) return spec.message;
  return action === 'deactivate' ? 'The record has been deactivated.' : 'The record has been activated.';
}

/** A close activity's columns with its lookup to the closed record, bound through the activity table's relationship. */
export function closeActivityValues(store, activity, entity, mapping, recordId) {
  let relationships;
  try {
    relationships = store.resolveMapping(activity.table).relationships ?? {};
  } catch {
    relationships = {};
  }
  const binding = Object.entries(relationships).find(
    ([, relation]) =>
      relation.many === false && relation.from === activity.lookup && relation.entity === canonical(entity),
  );
  return {
    ...activity.values,
    ...(binding && mapping.entitySet
      ? { [`${binding[0]}@odata.bind`]: `/${mapping.entitySet}(${canonical(recordId)})` }
      : { [activity.lookup]: { id: canonical(recordId), logical_name: canonical(entity) } }),
  };
}

/**
 * A portal form's record writes on a local store, inside the caller's store transaction: through the organization's
 * internal entries (dataverse-records.mjs, store.recordPipeline) when the store has an organization, so a form submission
 * runs the organization rules (state defaults, record hooks, audit and version columns, alternate-key answers) like any
 * other write; the form has authorized the write with its own permission checks. Without an organization the store writes.
 * options are the store write options of the caller (e.g. portalRequest); values are not coerced.
 * Every portal write outside the Web API (forms, list and subgrid actions, notes, server logic's Dataverse connector) uses
 * this one path, so enhanced authorization's principal (portal-authorization.mjs) and column security apply to all of them.
 */
export function portalRecordWrites(store, options = {}) {
  const records = store.recordPipeline;
  const internal = (identity) => [
    {
      identity,
      portal: true,
      caller: null,
      method: 'POST',
      headers: {},
      ...store.portalAuthorization?.principal(identity),
    },
    { authorized: true, writeOptions: { coerce: false, dataverseWebApi: false, ...options } },
  ];
  return {
    create: (entity, values, identity) => {
      if (!records) return store.createRecordAsync(entity, values, identity, options);
      const [c, opts] = internal(identity);
      // Enhanced authorization creates the row as the mapped user, whose roles must admit its owner.
      return records.createInternal(
        c,
        entity,
        { ...values },
        { ...opts, authorizeOwner: Boolean(c.user) && store.enforcesPermissions() },
      );
    },
    update: (entity, id, values, identity) => {
      if (!records) return store.updateRecordAsync(entity, id, values, identity, options);
      const [c, opts] = internal(identity);
      return records.updateInternal(c, entity, id, { ...values }, opts);
    },
    remove: (entity, id, identity) => {
      if (!records) return store.removeRecordAsync(entity, id, identity, options);
      const [c, opts] = internal(identity);
      return records.removeInternal(c, entity, id, opts);
    },
    // The Associate that a form whose address names a parent sends for the row it has just created below `id`. The create
    // has stored the lookup and carried the visitor's checks, which are asked again; the write only runs the steps of the
    // message. Enhanced authorization was not recorded and sends none. A synchronous step that refuses the Update inside
    // it undoes the Associate alone and is answered as { step, message }: the row stays (recorded 2026-12-24, two runs).
    link: async (entity, id, navigation, targetId, identity) => {
      if (!records || store.enhancedAuthorization()) return null;
      const [c, { writeOptions }] = internal(identity);
      const associate = () =>
        records.associateInternal(c, entity, id, navigation, [targetId], {
          authorized: true,
          writeOptions: { ...writeOptions, savedLink: true },
        });
      try {
        await store.sdkMutationAsync(associate, { joined: true });
        return null;
      } catch (error) {
        const refusal = savedLinkRefusal(error);
        if (!refusal) throw error;
        return { ...refusal, name: store.pluginPipeline?.steps?.().find((step) => step.id === refusal.step)?.name };
      }
    },
    // The Associate of a many-to-many parent: the visitor's rights first, then the message and its steps (recorded
    // 2026-12-24, two runs, for a subgrid's create dialog). Enhanced authorization was not recorded and runs no step.
    associate: async (entity, id, navigation, targetId, identity, { createdRow = false } = {}) => {
      if (!records || store.enhancedAuthorization())
        return store.changeAssociationRecord(entity, id, navigation, targetId, identity, true);
      const [c, options] = internal(identity);
      const writeOptions = { ...options.writeOptions, createdRow };
      store.authorizedAssociation(entity, id, navigation, targetId, identity, writeOptions);
      return records.associateInternal(c, entity, id, navigation, [targetId], { authorized: true, writeOptions });
    },
    // The column of a basic form's save that column security refuses the site's application user, or null.
    refusedColumn: (entity, columns, operation, id, identity) =>
      store.portalAuthorization?.refusedColumn(identity, entity, columns, operation, id) ?? null,
    // The row whose file column holds this file, when the signed-in visitor has every right on it by table permissions; else
    // null. Not recorded, and so closed: fewer rights, no permission check, and enhanced authorization.
    rowOfFile: (entity, column, fileId, identity) => {
      const signedIn = Boolean(identity?.contactId ?? identity?.id) && !identity.admin && !internal(identity)[0].user;
      if (!fileId || !signedIn || store.state.settings.permissionMode === 'permissive') return null;
      const mapping = store.resolveMapping(entity);
      const row = store.tableRows(mapping.logicalName).find((item) => canonical(scalar(item[column])) === fileId);
      const rights = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
      return row && rights.every((right) => store.allowed(mapping.logicalName, right, row, identity))
        ? canonical(row[mapping.idColumn])
        : null;
    },
    // The content of a file or image column. It is stored before the row's own update (recorded 2026-12-24, two runs), so
    // the table permission is checked here too. The recording could not show the file's own messages: they are those of the
    // portal's file request. Enhanced authorization's user is held to its column security.
    file: (entity, id, column, { operation, name, type, content }, identity) => {
      const write = records?.organizationApi?.records?.fileContentSyncInternal;
      if (!write) fail('File columns need an organization file store.', 501, 'FormFileColumnUnsupported');
      const [c] = internal(identity);
      if (store.assertAllowed) {
        const mapping = store.resolveMapping(entity);
        store.assertAllowed(mapping.logicalName, 'update', store.findByKey(mapping, id), identity);
      }
      return write(
        { ...c, authorized: !c.user, sendsFileUpdates: true },
        {
          operation,
          entity,
          id,
          column,
          ...(operation === 'upload'
            ? { fileName: name, contentType: type, bytes: Buffer.from(content, 'base64') }
            : {}),
        },
      );
    },
  };
}

// The columns a basic form's save writes, as its Target has them: every column of an insert, the changed ones of an
// update. A lookup that an insert leaves empty is in no values.
function targetColumns({ create, values, current, changed, mapping }) {
  const columns = Object.keys(values).map((key) => {
    const relation = key.endsWith('@odata.bind') ? mapping.relationships?.[key.slice(0, -11)] : null;
    return canonical(relation?.from ?? key);
  });
  if (create) return columns;
  return columns.filter((column) => {
    const read = scalar(current[column]),
      posted = scalar(changed[column]);
    return !(empty(read) && empty(posted)) && String(read) !== String(posted);
  });
}

/**
 * Recorded (basic form, columns without a masking rule, two runs): the portal writes as its application user, so a save
 * that writes a secured column without that user's permission is refused as a whole. An insert writes every column of
 * the form, empty ones too. A finding tells the developer which membership is missing; the column's value stays out.
 */
function assertApplicationUserColumns(operations, save) {
  const { create, schema, recordId, identity, form, diagnostic } = save;
  const operation = create ? 'create' : 'update';
  const refused = operations.refusedColumn?.(schema.entity, targetColumns(save), operation, recordId, identity);
  if (!refused) return;
  const { column, user } = refused;
  diagnostic({
    code: 'FORM_SECURED_COLUMN_REFUSED',
    severity: 'warning',
    form,
    table: schema.entity,
    column,
    message: `Form "${form}" cannot ${create ? 'create a row' : 'save this change'}: the column ${column} of ${schema.entity} is secured, and the site's application user ${user.fullname ?? user.systemuserid} is a member of no column security profile that allows ${operation} on it. Add the application user to such a profile.`,
  });
  throw denied(operation, user, column, schema.entity);
}

// The refusal of a secured column as a basic form shows it: the column and the table by their display names (recorded).
function withDisplayNames(error, store) {
  const { operation, user, column, entity } = error.columnSecurity;
  const mapping = store.resolveMapping(entity);
  const table =
    store.recordPipeline?.organizationApi?.metadata?.displayName?.(entity) ??
    displayLabel(store, { labels: mapping?.dataverseMetadata?.labels?.DisplayName });
  const name = displayLabel(store, store.fieldDefinition?.(entity, column));
  error.message = deniedMessage(operation, user, name ?? column, table ?? entity);
  return error;
}

const fileColumnError = (field, message) => {
  const text = `${field.label}: ${message}`;
  return new DataError(text, 400, 'FormFileColumnInvalid', {
    validationErrors: [{ field: field.name, code: 'FormFileColumnInvalid', message: text }],
  });
};

// The file and image columns a submission changes, checked against the form: only an editable one of the record's form
// takes a file. A record that is not created yet takes none, as the form offers no control for it.
// A deletion removes the file that the posted id names, so one that is not the record's own leaves the record's file and is
// answered as `otherFile` (recorded 2026-12-24, two runs).
function submittedFileColumns(posted, fields, create, current) {
  if (posted == null) return [];
  if (!Array.isArray(posted)) fail('File columns must be a list', 400, 'FormFileColumnInvalid');
  if (create) return [];
  const namesOther = ({ fileId }, field) =>
    fileId != null && (!fileId || canonical(fileId) !== canonical(scalar(current[field.name]) ?? ''));
  return posted.flatMap((file) => {
    const field = fields.find((candidate) => canonical(candidate.name) === canonical(file?.field));
    if (!field || !['file', 'image'].includes(nativeControlKind(field)))
      fail(`File column '${file?.field}' is not bound to this native form`, 403, 'FormFieldNotBound');
    if (field.readOnly) fail(`Field '${field.name}' is read-only in this native form`, 403, 'FormFieldReadOnly');
    if (file.operation === 'delete')
      return { field, operation: 'delete', ...(namesOther(file, field) ? { otherFile: canonical(file.fileId) } : {}) };
    if (typeof file.name !== 'string' || !file.name || typeof file.content !== 'string')
      fail('A file column needs a file name and base64 content', 400, 'FormFileColumnInvalid');
    if (!file.content) throw fileColumnError(field, 'This file is empty. Choose a file with content.');
    return { field, operation: 'upload', name: file.name, type: file.type, content: file.content };
  });
}

// The associations and the notes of a saved row, inside the record's write unit.
async function saveRelations(operations, relations, savedId, identity) {
  for (const relation of relations) {
    if (!operations.associate)
      fail('Native form reference association requires an association provider', 501, 'FormReferenceUnsupported');
    await operations.associate(relation.entity, relation.id, relation.navigation, savedId, identity, relation);
  }
}
async function saveNotes(operations, notes, savedId, { store, identity }) {
  for (const note of notes) {
    const values = note.values(savedId);
    if (!note.id) await operations.create('annotation', values, identity);
    else if (note.linkOnly) {
      // The upload has made and linked the note. The save names the same record again, which asks for Write on the note and
      // for no Append or Append To: Create, Append and Write save the form (hosted session F2, attach runs k and l).
      const row = store.findByKey(store.resolveMapping('annotation'), note.id);
      store.assertAllowed('annotation', 'update', row, identity);
      await operations.update('annotation', note.id, values, { ...identity, admin: true });
    } else await operations.update('annotation', note.id, values, identity);
  }
}
// Writes the files inside the record's write unit. What the column refuses (size, blocked extension, bytes of no image)
// is a message at the field, and the unit leaves the record unchanged.
async function writeFileColumns(operations, files, { entity, id, identity }) {
  for (const { field, ...file } of files) {
    if (!operations.file) fail('File columns need a file provider.', 501, 'FormFileColumnUnsupported');
    try {
      await operations.file(entity, id, field.name, file, identity);
    } catch (error) {
      if (!(error instanceof DataError) || error.status !== 400) throw error;
      throw fileColumnError(field, error.message);
    }
  }
}

// The hosted form deletes the file of the row that the posted id names, not that of the edited row (recorded 2026-12-24, two
// runs, on a basic form, for a second row of the same table on which the visitor has every right). The provider names such
// a row; any other id removes nothing. Answers what was removed, for the finding.
async function deleteOtherFiles(operations, files, { entity, identity }) {
  const removed = [];
  for (const { field, otherFile } of files) {
    const id = operations.rowOfFile?.(entity, field.name, otherFile, identity);
    if (!id) continue;
    await writeFileColumns(operations, [{ field, operation: 'delete' }], { entity, id, identity });
    removed.push({ column: field.name, id });
  }
  return removed;
}

// Form and step metadata take precedence over the site's legacy container. The provider owns the account.
function attachmentContainer(portal, component) {
  const container =
    String(portalField(component, 'containername', '')).trim() ||
    String(siteSetting(portal, 'FileStorage/CloudStorageContainerName') ?? '').trim() ||
    'attachments';
  if (!validBlobContainer(container))
    fail('The form attachment storage container name is invalid.', 500, 'FormAttachmentContainerInvalid');
  return container;
}

const cloudKey = (container, name) =>
  `${container}/${randomUUID()}/${
    String(name)
      .toLowerCase()
      .replace(/[^a-z0-9_.-]/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 200) || 'file'
  }`;
// A cloud placeholder note body as Mirage writes it, here and in the Azure file Web API (portal-file-api.mjs): exactly
// { Name, Type, Size, Url } in that order, Url a provider key <container>/<guid>/<file name in key characters>.
const PLACEHOLDER_KEYS = 'Name,Type,Size,Url';
const PLACEHOLDER_URL = /^[a-z0-9][a-z0-9_.-]*\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/[a-z0-9][a-z0-9_.-]*$/;
/** True when a note body's text is a cloud attachment placeholder (it names a storage key, not file content). */
export function isCloudAttachmentPlaceholder(text) {
  if (typeof text !== 'string' || text.length > 4096) return false;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).join(',') === PLACEHOLDER_KEYS &&
    typeof value.Name === 'string' &&
    typeof value.Type === 'string' &&
    Number.isSafeInteger(value.Size) &&
    value.Size >= 0 &&
    typeof value.Url === 'string' &&
    PLACEHOLDER_URL.test(value.Url)
  );
}
/** The note-text prefix that marks portal-visible notes: site setting KnowledgeManagement/NotesFilter, `*WEB*` by default. */
export const notesFilter = (portal) => siteSetting(portal ?? {}, 'KnowledgeManagement/NotesFilter') ?? '*WEB*';

// Basic form modes (adx_mode) as the form span names them.
const FORM_MODES = { 100000000: 'insert', 100000001: 'edit', 100000002: 'readonly' };

function lookupBindingId(value) {
  const captured = value.match(/\(([^()]*)\)$/)?.[1] ?? value;
  try {
    return decodeURIComponent(captured);
  } catch {
    return fail('Lookup binding is not a valid entity reference', 400, 'InvalidLookup');
  }
}

// A record id compares equal in any case, with or without braces; every other value compares as its text.
const comparable = (value) => {
  const raw = String(scalar(value));
  return /^\{?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?$/i.test(raw) ? canonical(raw) : raw;
};

// The table and id of the record a posted lookup names, or null when the sources do not say which table the lookup holds.
// Of a polymorphic lookup it is the table the post names: only that table's permissions count.
function postedLookupRecord(field, value, { target, mapping, store }) {
  let entity = target ?? value?.logical_name;
  if (!entity) {
    const relations = Object.values(mapping.relationships ?? {}).filter(
      (relation) => relation.many === false && relation.from === field.name,
    );
    entity =
      relations.length > 1 ? store.bareLookupHolder(relations, { [field.name]: value })?.entity : relations[0]?.entity;
  }
  return entity ? { entity: canonical(entity), id: value?.id ?? value?.value ?? value } : null;
}

const refusedRead = (error) => Number(error?.status ?? error?.statusCode) === 403;

/**
 * Whether a drop-down lookup offers the posted record: a row the visitor may read of its view (of its table when no view
 * is known), or the record the form shows before an edit. The view comes from the exported form, never from the post. An
 * insert form of `table` whose list renders without the rows of its view offers none of them.
 */
async function offersLookupOption(field, posted, access) {
  const { entity, id } = posted;
  if (await listsLookupRow(field, posted, access)) return true;
  const value = await access.shown();
  return (
    !empty(scalar(value)) && comparable(value) === comparable(id) && canonical(value.logical_name ?? entity) === entity
  );
}

async function listsLookupRow(
  field,
  { entity, id },
  { metadata, store, identity, website, readProvider, insert, table },
) {
  const view = formLookupView(field, entity, metadata);
  if (insert && view?.fetchXml && dropdownLookupWithheld(view.fetchXml, { store, identity, target: entity, table }))
    return false;
  try {
    return view?.fetchXml
      ? await lookupViewContains(view, {
          entity,
          idColumn: store.resolveMapping(entity).idColumn,
          recordId: id,
          identity,
          website,
          readProvider,
        })
      : await readProvider.get(entity, id, identity, { skipPluginRead: true });
  } catch (error) {
    // The form renders no options of a table the visitor may not read.
    if (!refusedRead(error)) throw error;
    return false;
  }
}

/**
 * The records the posted lookups name, read with the visitor's table permissions before the write. A lookup's view is
 * not consulted (recorded 2026-12-22 on insert and edit): a readable record outside it is saved. One unreadable record
 * brings the form back with a single summary entry, and an id without a row fails the request.
 */
async function requirePostedLookups(posted, access) {
  let missing = null;
  for (const lookup of posted) if (await isMissing(lookup, access)) missing ??= lookup;
  if (missing)
    fail(
      `Entity '${missing.entity}' With Id = ${canonical(missing.id)} Does Not Exist`,
      500,
      'FormLookupRecordNotFound',
    );
}

async function isMissing({ entity, id }, { store, identity, readProvider, sendsReads }) {
  const mapping = store.resolveMapping(entity);
  // An elastic row is found only with its partition, which the lookup does not post.
  const elastic = isElastic(mapping);
  const xml = sendsReads && !elastic ? postedLookupFetch(entity, mapping.idColumn, canonical(id)) : null;
  if (xml) await sendLookupRead(readProvider, xml, { ...identity, admin: true });
  let refusal = null;
  try {
    if (!(await readProvider.get(entity, id, identity, { skipPluginRead: true }))) return !elastic;
  } catch (error) {
    if (refusedRead(error)) refusal = error;
    else if (Number(error?.status) !== 404) throw error;
    // A connected portal's Web API also answers 404 for a table it does not expose: its own save decides.
    else return error.code !== 'LIVE_BRIDGE' && !elastic;
  }
  if (xml && readsWithinScope(store, entity, identity)) await sendLookupRead(readProvider, xml, identity);
  if (refusal)
    throw new DataError(APPROPRIATE_PERMISSIONS, 403, 'PermissionDenied', {
      ...refusal.details,
      validationErrors: [{ code: 'PermissionDenied', message: APPROPRIATE_PERMISSIONS }],
    });
  return false;
}

/** The read by id of the parent that the address of an insert form names; the hosted form sends it before the Create. */
async function readPageParent({ entity, id }, { store, identity, readProvider }) {
  const mapping = store.resolveMapping(entity);
  if (isElastic(mapping)) return;
  await sendLookupRead(readProvider, postedLookupFetch(entity, mapping.idColumn, id), { ...identity, admin: true });
}

/**
 * A parent that the visitor may not append to refuses the save before the Create and its steps (recorded 2026-12-24, two
 * runs, for a parent outside the visitor's Contact scope). The rights on the new row are the Create's own check.
 */
function assertPageParent({ entity, id }, child, { store, identity, observed }) {
  const mapping = store.resolveMapping(entity);
  const row = store.associationEnforced() && store.findByKey(mapping, id, { readOnly: true });
  if (!row) return;
  try {
    store.assertAllowed(mapping.logicalName, 'append', row, identity, child);
  } catch (error) {
    throw failedSave(dialogRefusal(error, observed));
  }
}

/** The page shows a success when a step refused the Update inside the Associate; the finding tells the developer. */
function reportRefusedLink(refusal, { relationship, component, form, entity, diagnostic }) {
  if (!refusal) return;
  const { step, name, message } = refusal;
  const label = name ? `'${name}' (${step})` : step;
  diagnostic({
    code: 'FORM_ASSOCIATE_REFUSED',
    severity: 'warning',
    component,
    form,
    entity,
    relationship,
    stepId: step,
    message:
      `The plug-in step ${label} refused the Update that the Associate of relationship ` +
      `'${relationship}' runs on the new ${entity} row: ${message} The row is saved with its parent and the page shows ` +
      'the success, as a live site does; the work of the Associate and of its Update is undone.',
  });
}

/** The parent that the address of an insert form names and its collection that holds the new row: { entity, id, navigation }. */
function pageParentOf(store, { entity, id, relationship }, child) {
  const collection = Object.entries(store.resolveMapping(entity).relationships ?? {}).find(
    ([, relation]) =>
      relation.many && !relation.intersect && relation.schemaName === relationship && relation.entity === child,
  );
  return { entity, id, navigation: collection?.[0] };
}

const FORM_DIALOG = /^\/_portal\/modal-form-template-path(?:\/|$)/i;

/**
 * The create dialog shows a missing right in the validation summary, without a message panel (recorded 2026-12-24, two
 * runs, for a chosen lookup). A site that states the panel or its text in `observed` keeps the panel.
 */
function dialogRefusal(error, observed) {
  if (error?.code !== 'PermissionDenied' || error.details?.validationErrors?.length) return error;
  if (observed?.formSubmissionErrorMarkup || observed?.formSubmissionErrorMessage) return error;
  error.details = {
    ...error.details,
    validationErrors: [{ code: 'PermissionDenied', message: APPROPRIATE_PERMISSIONS }],
  };
  return error;
}

/** Notes on a failed save of a basic form whether a signed-in contact posted it from a page, not from a dialog. */
function noteFormPage(error, { kind, pageUrl, identity }) {
  if (error && typeof error === 'object' && kind === 'entityform')
    error.signedInPageForm =
      signedInForForm(identity) &&
      !/\/_portal\/modal-form-template-path(?:\/|$)/i.test(new URL(pageUrl ?? '/', 'http://localhost/').pathname);
  return error;
}

/** A plug-in step that fails this read fails the save, as one of the Create does. */
async function sendLookupRead(readProvider, xml, identity) {
  try {
    await readProvider.fetchXml(xml, identity);
  } catch (error) {
    throw failedSave(error);
  }
}

/** The visitor's read permissions on the table all have a scope that the portal writes into its query. */
function readsWithinScope(store, entity, identity) {
  if (store.state.settings.permissionMode === 'permissive') return false;
  const grants = store.rules(entity, 'read', identity);
  return grants.length > 0 && grants.every((grant) => (grant.scope ?? 'global') !== 'global');
}

/** The Basic or Advanced Form metadata row of one attribute. */
const attributeMetadata = (formMetadata, name) =>
  formMetadata.find(
    (row) =>
      Number(portalField(row, 'type') ?? 100000000) === 100000000 && portalField(row, 'attributelogicalname') === name,
  );

// A save updates the record that the form's record source names; a posted recordId may only repeat that record.
// A record reached through the current contact or an associated record is never replaced by a posted recordId.
async function savedRecordId({ bodyRecordId, query, ...source }) {
  const record = await resolveFormRecord({ ...source, context: { request: { params: query } } });
  const id = record.id ? canonical(record.id) : null;
  const posted = bodyRecordId ? canonical(bodyRecordId) : null;
  const contactNamed = Boolean(record.sourceType || record.createOnNull);
  if (posted && (id || contactNamed) && posted !== id)
    fail('The submitted record differs from the form record source', 403, 'FormRecordMismatch');
  return id ?? posted;
}

function assertFormWorkflowDataScope(store, entity, identity) {
  const providers = store.recordPipeline?.virtualProviders;
  if (!providers) return;
  const assertLocal = (logical) => {
    if (providers.status(logical).virtual)
      fail('A Basic Form workflow requires a local target and local permission sources.', 501, 'WorkflowUnsupported');
  };
  assertLocal(entity);
  store.addPortalPermissionSources(
    identity,
    [
      [entity, 'read'],
      [entity, 'update'],
    ],
    assertLocal,
  );
}

async function submitBasicFormWorkflow({
  body,
  definition,
  schema,
  metadata,
  store,
  readProvider,
  identity,
  workflowIdentity,
  runFormWorkflow,
  ensureActionSource,
  query,
  portal,
  pageUrl,
  text,
}) {
  const entity = canonical(schema.entity);
  if (!runFormWorkflow || schema.approximated || entity !== canonical(definition.entityName))
    fail('This Basic Form workflow does not have a qualified local form and runner.', 501, 'WorkflowUnsupported');
  if (
    Object.keys(body.values).length ||
    (body.attachments != null && (!Array.isArray(body.attachments) || body.attachments.length))
  )
    fail('Record actions do not accept field changes or attachments', 400, 'FormActionInvalid');
  const configured = Number.isSafeInteger(body.actionIndex)
    ? nativeFormActions(definition.metadata)[body.actionIndex]
    : null;
  const workflowId = nativeFormWorkflowId(configured);
  if (!workflowId || typeof body.workflowId !== 'string' || canonical(body.workflowId) !== workflowId)
    fail('This workflow action is not configured for the Basic Form', 403, 'FormActionNotEnabled');

  const mapping = store.resolveMapping(entity);
  const recordId = canonical(body.recordId);
  let current;
  await runFormWorkflow({
    verify: ensureActionSource,
    authorize: async () => {
      ensureActionSource?.();
      const visitor = throughForm(workflowIdentity?.() ?? identity);
      assertFormWorkflowDataScope(store, entity, visitor);
      const source = await resolveFormRecord({
        kind: 'entityform',
        definition,
        schema,
        metadata,
        context: { request: { params: query } },
        readProvider,
        store,
        identity: visitor,
      });
      if (![100000001, 100000002].includes(source.mode) || !recordId)
        fail('Record actions require an existing record', 400, 'FormRecordRequired');
      if (!source.id || canonical(source.id) !== recordId)
        fail('The submitted record differs from the form record source', 403, 'FormRecordMismatch');
      current = await readProvider.get(entity, recordId, visitor);
      const stored = current && store.get(entity, recordId, { admin: true });
      if (!stored || !store.allowed(entity, 'update', stored, visitor))
        fail('This action requires read and write access to the selected record.', 403, 'AccessDenied');
      if (
        !(await nativeFormActionApplies(configured, {
          entity,
          idColumn: mapping.idColumn,
          recordId,
          readProvider,
          identity: visitor,
          context: { website: portal.website },
        }))
      )
        fail('This action is unavailable for the selected record.', 403, 'FormActionNotEnabled');
      return { workflowId, entity, recordId, identity: visitor };
    },
  });
  const redirect = [1, 2].includes(Number(configured.OnComplete))
    ? redirectTarget(
        { adx_redirectwebpage: configured.RedirectWebpageId, adx_redirecturl: configured.RedirectUrl },
        { portal, recordId, record: current, requestUrl: pageUrl },
      )
    : null;
  return {
    recordId,
    entity,
    operation: 'workflow',
    componentId: definition.id,
    name: mapping.nameColumn ? (current[mapping.nameColumn] ?? null) : null,
    outcome: redirect
      ? { type: 'redirect', url: redirect }
      : {
          type: 'message',
          message: text(configured.SuccessMessage, 'The workflow ran successfully.'),
          hideForm: false,
        },
  };
}

// Removes every value a write has for one column: its plain name in any case and the bind of each of its navigations.
function valueKeysOf(values, mapping, column) {
  return Object.keys(values).filter((key) => {
    const relation = key.endsWith('@odata.bind') ? mapping.relationships?.[key.slice(0, -11)] : null;
    return canonical(relation?.from ?? key) === column;
  });
}

function deleteColumnValues(values, mapping, column) {
  for (const key of valueKeysOf(values, mapping, column)) delete values[key];
}

/**
 * The Create of an insert form names a shown lookup that the visitor left empty, with null (recorded 2026-12-24, two runs,
 * on a lookup with one target table). An owner and a currency stay out: Dataverse fills them when the create leaves them out.
 */
function nameEmptyLookups(values, { fields, assigned, mapping }) {
  for (const field of fields) {
    const column = canonical(field.name);
    if (field.type !== 'lookup' || field.dataverseType === 'owner' || field.hidden || field.readOnly) continue;
    if (['ownerid', 'transactioncurrencyid'].includes(column) || assigned.has(column)) continue;
    if (!valueKeysOf(values, mapping, column).length) values[column] = null;
  }
}

// The current contact's value for an on-save column. A row leaves out a column without a value (a live answer, column
// security), so an absent value of a column the contact table has is an empty one, which clears the target.
function contactOnSaveValue(contact, attribute, field, store) {
  const value = contact[attribute];
  if (value === undefined && !store.fieldDefinition?.('contact', attribute) && !standardFields('contact')?.[attribute])
    fail(`On-save contact attribute '${attribute}' is absent`, 501, 'FormSaveAttributeUnresolved');
  const text = ['text', 'textarea', 'email', 'url', undefined].includes(field.type);
  return empty(scalar(value)) && !(text && value === '') ? null : value;
}

function onSaveBoolean(name, value) {
  if (value === true || value === false) return value;
  if (!/^(true|false|0|1)$/i.test(String(value)))
    fail(`On-save boolean '${name}' is invalid`, 501, 'FormSaveValueInvalid');
  return /^(true|1)$/i.test(String(value));
}

function onSaveNumber(field, name, value) {
  const number = Number(value);
  if (value === '' || !Number.isFinite(number))
    fail(`On-save number '${name}' is invalid`, 501, 'FormSaveValueInvalid');
  if ((field.options || /^(int|picklist|state|status)$/i.test(field.dataverseType ?? '')) && !Number.isInteger(number))
    fail(`On-save integer '${name}' is invalid`, 501, 'FormSaveValueInvalid');
  return number;
}

// The offset and the zone name a written date ends with.
const WRITTEN_OFFSET = /(?<=:\d{2}|[ap]m|utc|gmt) ?[+-]\d{1,2}(?::?\d{2})?$/i;
const WRITTEN_ZONE = / ?(?:z|utc|gmt|[ecmp][sd]t)$/i;

// A date without a zone is read in UTC, so the saved value does not depend on the computer's time zone. A DateOnly column
// takes the calendar day as written, the other date columns the instant.
function onSaveDate(field, name, value, definition) {
  const dateOnly = isDateOnlyField(dateTimeBehavior(field) ? field : (definition ?? field));
  const text = String(value).trim();
  const day = /^(\d{4}-\d{2}-\d{2})(?=$|[T ])/.exec(text)?.[1];
  let ms = parseDateValue(value)?.ms ?? Number.NaN;
  if (Number.isNaN(ms) && (!day || parseDateValue(day))) {
    const local = text.replace(WRITTEN_OFFSET, '').replace(WRITTEN_ZONE, '');
    ms = Date.parse(local === text || dateOnly ? `${local} UTC` : text);
    if (Number.isNaN(ms)) ms = Date.parse(text);
  }
  if (Number.isNaN(ms)) fail(`On-save date '${name}' is invalid`, 501, 'FormSaveValueInvalid');
  const instant = new Date(ms).toISOString();
  return dateOnly ? (day ?? instant.slice(0, 10)) : instant;
}

/** The value an on-save setting writes to a column that is not a lookup; null clears a column of any type. */
function onSaveColumnValue(field, name, value, definition) {
  if (![undefined, 'text', 'textarea', 'email', 'url', ...ON_SAVE_CONVERTED].includes(field.type))
    fail(`On-save field type '${field.type}' is unsupported`, 501, 'FormSaveAttributeUnsupported');
  if (value === null) return null;
  if (['boolean', 'checkbox'].includes(field.type)) return onSaveBoolean(name, value);
  if (field.type === 'number') return onSaveNumber(field, name, value);
  if (['date', 'datetime-local'].includes(field.type)) return onSaveDate(field, name, value, definition);
  return value;
}
const ON_SAVE_CONVERTED = ['boolean', 'checkbox', 'number', 'date', 'datetime-local'];

/**
 * A portal form submission (a basic or advanced form save, a step, a record state action) is one `form` span above the
 * Dataverse operations it runs (D-R3-10): the form, its kind, mode, the action (button) and table; at level full the
 * submitted values as input and the outcome as output. The submission itself is submitForm below.
 */
export function submitPortalForm(kind, componentId, body, options = {}) {
  const traces = options.store?.traces;
  if (!traces?.enabled) return submitForm(kind, componentId, body, options);
  const definition = (kind === 'webform' ? options.portal?.advancedForms : options.portal?.forms)?.find(
    (row) => canonical(row.id) === canonical(componentId),
  );
  const label = definition?.name ?? String(componentId);
  return traces.wrap(
    {
      kind: 'form',
      name: `${kind === 'webform' ? 'Advanced form' : 'Basic form'} ${label}`,
      module: 'portal',
      operation: 'submit',
      entity: definition?.entityName ?? null,
      recordId: typeof body?.recordId === 'string' && body.recordId ? canonical(body.recordId) : null,
      attributes: {
        form: label,
        formId: definition?.id ?? String(componentId),
        formKind: kind,
        mode: FORM_MODES[Number(definition?.mode)] ?? null,
        button: typeof body?.action === 'string' ? body.action : 'submit',
        stepId: body?.stepId ?? null,
        native: options.nativePostback === true,
      },
      input: () => body?.values ?? null,
    },
    async (span) => {
      const result = await submitForm(kind, componentId, body, options);
      span.setEntity(result?.entity ?? definition?.entityName ?? null, result?.recordId ?? null);
      span.set({ formOperation: result?.operation ?? null, outcome: result?.outcome?.type ?? null });
      span.output(() => ({
        operation: result?.operation ?? null,
        recordId: result?.recordId ?? null,
        stepId: result?.stepId ?? null,
        outcome: result?.outcome ?? null,
      }));
      return result;
    },
  );
}

/* NOSONAR */

/* NOSONAR */

/** Native form saves have their own schema and table-permission boundary, separate from Web API site settings. */
/* NOSONAR: single-pass routine, splitting it would change shared state */ /* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function submitForm(
  kind,
  componentId,
  body,
  {
    portal,
    store,
    schemas = {},
    metadata = null,
    globalChoices,
    identity = {},
    writeProvider = store,
    readProvider = store,
    now = () => new Date(clockFunction(store.clock ?? systemClock)()),
    requestUrl,
    // The runtime's advanced form sessions and the request's session owner (webFormSessionOwner).
    sessions = librarySessions,
    owner,
    // The request's selected website language: { lcid, defaultLcid }.
    language = {},
    // A signed-in contact's multistep session is an adx_webformsession row when the form writes to the local store
    // (web-form-session-row.mjs); userHostAddress is the visitor's address the row records.
    webFormSessionRows = writeProvider === store,
    userHostAddress = null,
    // Whether an anonymous owner's visitor came from the browser's own cookie (an anonymous row needs it).
    anonymousIdentified = false,
    // Internal same-page adapter only; public JSON submissions retain their validation contract.
    nativePostback = false,
    stagedAttachments = [],
    nativeNumberLocales,
    // Cloud attachments (FileStorage/CloudStorageAccount): () => the guarded provider of storage route portalCloudAttachments
    // (throws ProviderError when the route is unset or not ready); diagnostic receives the refusal.
    cloudAttachments = null,
    verifyCaptcha = null,
    issueCaptcha = null,
    actionFiltersAvailable = true,
    ensureActionSource = null,
    runFormWorkflow = null,
    runFormMessage = null,
    // Runs a write of a record action outside the request's own host change (server.mjs change).
    hostChange = (fn) => fn(),
    workflowIdentity = null,
    diagnostic = () => {},
    // The site's observed block, for how the dialog shows a refusal.
    observed = null,
    // The zone of the visitor's posted dates (portal-visitor-zone.mjs visitorZone); UTC by default.
    timeZone = 0,
    // Counts the characters the required rich-text check scans ({ scanned }) when given.
    validationWork = null,
  },
) {
  identity = throughForm(identity);
  const text = (value, fallback = '') => formText(value, fallback, language);
  if (!['entityform', 'webform'].includes(kind)) fail('Unsupported native form kind', 404);
  const definition = (kind === 'webform' ? portal.advancedForms : portal.forms)?.find(
    (row) => canonical(row.id) === canonical(componentId),
  );
  if (!definition) fail('Native form is not exported', 404, 'FormNotFound');
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !body.values ||
    typeof body.values !== 'object' ||
    Array.isArray(body.values)
  )
    fail('Native form submission requires a values object');
  const action = body.action ?? 'submit';
  if (!['submit', 'previous', 'workflow', ...Object.keys(NATIVE_STATE_ACTIONS)].includes(action))
    fail('Unsupported native form action', 400, 'InvalidFormAction');
  const stateAction = NATIVE_STATE_ACTIONS[action];
  if (stateAction && kind !== 'entityform') fail('Record state actions require a basic form', 400, 'InvalidFormAction');
  if (action === 'workflow' && kind !== 'entityform')
    fail('Workflow actions require a Basic Form', 400, 'InvalidFormAction');
  const pageUrl = (() => {
    try {
      const base = new URL(requestUrl ?? 'http://localhost/');
      const query = body.query && typeof body.query === 'object' && !Array.isArray(body.query) ? body.query : {};
      const target = new URL(
        typeof body.pageUrl === 'string' && body.pageUrl.startsWith('/') ? body.pageUrl : base.pathname,
        base,
      );
      for (const [key, value] of Object.entries(query))
        if (typeof value === 'string') target.searchParams.set(key, value);
      return target.href;
    } catch {
      return requestUrl;
    }
  })();
  const query = body.query && typeof body.query === 'object' && !Array.isArray(body.query) ? body.query : {};
  // Forms whose systemform is absent from the solutions submit the approximated layout
  // that the renderer displayed (lib/form-schema-fallback.mjs).
  let formSchema = schemas[definition.id] ?? schemas[definition.name];
  if (!formSchema && kind === 'entityform') formSchema = approximateFormSchema({ definition, portal, metadata });
  if (kind === 'webform')
    formSchema = approximateAdvancedFormSchema({ definition, portal, metadata, schema: formSchema });
  if (!formSchema) fail('Native form layout is unresolved', 501, 'FormSchemaRequired');
  let schema = formSchema;
  let session = null;
  const startNew = truthy(portalField(definition.metadata ?? {}, 'startnewsessiononload'));
  const formStep = (id) => formSchema.steps?.find((step) => canonical(step.stepId) === canonical(id));
  const sessionRow =
    webFormSessionRows && store && formSchema.steps
      ? {
          identity,
          webform: { id: definition.id, name: definition.name ?? null },
          enhanced: !(portal.dataModel === 'standard' || portal.format === 'standard'),
          userHostAddress,
          anonymousIdentified,
          stepEntity: (id) => formStep(id)?.entity ?? formStep(id)?.entityName ?? definition.entityName ?? null,
          stepName: (id) =>
            (portal.records ?? []).find((record) => canonical(record.id) === canonical(id))?.name ??
            formStep(id)?.title ??
            null,
        }
      : null;
  const singleRecord = kind === 'webform' && singleRecordForm(definition.metadata, identity);
  if (schema.steps) {
    owner = owner === undefined ? webFormSessionOwner(identity) : owner;
    const access = await advancedFormAccess({
      definition,
      identity,
      owner,
      sessions,
      initialStepId: schema.initialStepId,
      readRecord: (entity, id) => readProvider.get(entity, id, identity),
      language,
    });
    if (access?.signIn) fail('Sign in to submit this form.', 401, access.code);
    if (access?.message) fail(access.message, 403, access.code);
    session =
      access?.session ??
      webFormSession({ webformId: definition.id, owner, sessionId: query.sessionid, startNew, sessions });
    // A submission names a step its session accepts (the current step or one it saved) or the
    // step its page URL opened directly (stepid, as platform step URLs and portal links carry).
    const stepId = body.stepId ?? query.stepid ?? session?.current ?? schema.initialStepId;
    const opened = typeof query.stepid === 'string' && canonical(query.stepid) === canonical(stepId);
    if (!opened && !sessionSteps(session, schema.initialStepId).has(canonical(stepId)))
      fail(
        `Step '${stepId}' is neither a step of this form session nor the step its page opened`,
        400,
        'InvalidFormStep',
      );
    schema = schema.steps.find((step) => canonical(step.stepId) === canonical(stepId));
    if (!schema || ['redirect', 'condition'].includes(schema.type))
      fail('Native form step does not accept a submission', 400, 'InvalidFormStep');
    session ??= sessions.create(definition.id, owner, startNew);
    if (action === 'previous') {
      const index = session.history.findIndex((entry) => canonical(entry.stepId) === canonical(schema.stepId));
      const previous = index > 0 ? session.history[index - 1] : session.history.at(-1);
      if (!previous || canonical(previous.stepId) === canonical(schema.stepId))
        fail('There is no previous step', 400, 'InvalidFormStep');
      if (portalField(schema.metadata ?? {}, 'movepreviouspermitted') === false)
        fail('Moving to the previous step is not permitted', 403, 'InvalidFormStep');
      const progress = { ...session, current: previous.stepId };
      await sessions.stage?.(session, progress, singleRecord, sessionRow);
      if (sessions.publish) sessions.publish(session, progress);
      else Object.assign(session, progress);
      return {
        operation: 'navigate',
        stepId: schema.stepId,
        recordId: previous.recordId ?? null,
        outcome: { type: 'step', url: nextStepUrl(previous.stepId, session, pageUrl, startNew) },
      };
    }
  } else if (body.stepId) fail('Basic forms do not accept an advanced step', 400, 'InvalidFormStep');
  else if (action === 'previous') fail('Basic forms do not have a previous step', 400, 'InvalidFormAction');
  if (schema.formXml)
    schema = {
      ...schema,
      ...schemaFromFormXml(schema.formXml, { ...schema, entity: schema.entity ?? definition.entityName }),
    };
  if (!schema.entity) fail('Native form table is unresolved', 501, 'FormEntityRequired');
  if (kind === 'entityform') identity = throughGridOrBasicForm(identity, schema.entity);
  const componentMetadata = schema.metadata ?? definition.metadata ?? {};
  if (action === 'workflow')
    return submitBasicFormWorkflow({
      body,
      definition,
      schema,
      metadata,
      store,
      readProvider,
      identity,
      workflowIdentity,
      runFormWorkflow,
      ensureActionSource,
      query,
      portal,
      pageUrl,
      text,
    });
  const captchaScope = { kind, formId: definition.id, stepId: schema.stepId };
  validateFormCaptcha(
    action,
    componentMetadata,
    identity,
    () => verifyCaptcha?.(captchaScope, body.captchaProofToken),
    // A postback refusal re-renders the form, which draws its own next challenge.
    () => (nativePostback ? null : issueCaptcha?.(captchaScope)),
  );
  let mode = Number(schema.mode ?? definition.mode);
  if (mode === 100000002 && !stateAction) {
    if (!session) fail('This native form is read-only', 403, 'FormReadOnly');
    // A read-only advanced form step saves nothing: Next records the step as visited and moves on
    // (its postback answers 302 ?stepid=<next>).
    const source = await resolveFormRecord({
      kind,
      definition,
      schema,
      metadata,
      context: { request: { params: query } },
      readProvider,
      store,
      identity,
      session,
    });
    const viewedId = source.id ? canonical(source.id) : null;
    let viewed;
    try {
      viewed = (viewedId && (await readProvider.get(schema.entity, viewedId, identity))) || {};
    } catch {
      viewed = {};
    }
    const next = await nextAdvancedFormStep(
      portal,
      formSchema,
      schema.nextStepId,
      { ...schema, recordId: viewedId, record: viewed },
      { definition, query, readProvider, store, identity, session },
    );
    checkForwardFormStep(session, schema, next);
    const { progress, outcome } = await stageFormProgress(sessions, session, schema, next, viewedId, viewed, {
      portal,
      pageUrl,
      startNew,
      singleRecord,
      text,
      sessionRow,
    });
    if (sessions.publish) sessions.publish(session, progress);
    else Object.assign(session, progress);
    return {
      record: null,
      recordId: viewedId,
      entity: schema.entity,
      operation: 'navigate',
      componentId: definition.id,
      stepId: schema.stepId,
      outcome,
    };
  }
  // A multistep insert step becomes an edit once its record exists in the session.
  const sessionRecordId = session ? sessionRecord(session, schema.stepId) : null;
  if (session && mode === 100000000 && sessionRecordId) mode = 100000001;
  // Allow Create If Null applies only to a record associated to the current portal user
  // (basic form 756150003, advanced form step 100000004), as when the form renders; an
  // advanced form step carries its own record source.
  const sourceMetadata = kind === 'webform' ? (schema.metadata ?? {}) : (definition.metadata ?? {});
  const sourceType = Number(portalField(sourceMetadata, 'entitysourcetype') ?? 0);
  const create =
    mode === 100000000 ||
    (!body.recordId &&
      [756150003, 100000004].includes(sourceType) &&
      truthy(portalField(sourceMetadata, 'recordsourceallowcreateonnull')));
  if (create && body.recordId) fail('A create form cannot select an existing record');
  const recordId = create
    ? (schema.recordId ?? sessionRecordId)
    : await savedRecordId({
        bodyRecordId: body.recordId,
        kind,
        definition,
        schema,
        metadata,
        query,
        readProvider,
        store,
        identity,
        session,
      });
  if (!create && !recordId) fail('This native form requires its record identifier', 400, 'FormRecordRequired');
  const mapping = store.resolveMapping(schema.entity);
  const configuredActions = nativeFormActions(componentMetadata);
  if (stateAction) {
    const matches = configuredActions
      .map((source, index) => ({ source, index }))
      .filter(
        ({ source, index }) =>
          source.Type === stateAction.type && (body.actionIndex == null || body.actionIndex === index),
      );
    if (matches.length !== 1)
      fail('This record action is not configured for the native form', 403, 'FormActionNotEnabled');
    const configured = matches[0].source;
    // A table-specific action (Close Case, Win Opportunity, ...) applies to its own table only.
    if (stateAction.table && canonical(schema.entity) !== stateAction.table)
      fail('This record action is not available for the form table', 403, 'FormActionNotEnabled');
    if (create) fail('Record actions require an existing record', 400, 'FormRecordRequired');
    if (Object.keys(body.values).length || (body.attachments?.length ?? 0))
      fail('Record actions do not accept field changes or attachments', 400, 'FormActionInvalid');
    const closeActivity = nativeCloseActivity(action, {
      configured,
      resolution: body.resolution && typeof body.resolution === 'object' ? body.resolution : null,
      now: now(),
    });
    const source = await resolveFormRecord({
      kind,
      definition,
      schema,
      metadata,
      context: { request: { params: query } },
      readProvider,
      store,
      identity,
    });
    if (!source.id || canonical(source.id) !== canonical(recordId))
      fail('The submitted record differs from the form record source', 403, 'FormRecordMismatch');
    const current = await readProvider.get(schema.entity, recordId, identity);
    if (!current)
      fail(`Entity '${schema.entity}' With Id = ${canonical(recordId)} Does Not Exist`, 404, 'FormRecordNotFound');
    // The record must be in the state the action accepts, before any write.
    assertActionSource(action, current);
    if (stateAction.messages) {
      await runFormMessageAction({
        action,
        spec: stateAction,
        configured,
        schema,
        mapping,
        recordId,
        current,
        store,
        identity,
        readProvider,
        available: actionFiltersAvailable,
        website: portal.website,
        ensureActionSource,
        runFormMessage,
        writeProvider,
        hostChange,
        now: now(),
      });
      return {
        record: null,
        recordId: canonical(recordId),
        entity: schema.entity,
        operation: action,
        componentId: definition.id,
        outcome: { type: 'message', message: text(configured.SuccessMessage, stateAction.message), hideForm: false },
      };
    }
    // Inside an action's write: the record's state and the exported criterion again, as a concurrent write may have
    // changed either since the read.
    const recheckAction = async () => {
      assertActionSource(action, store.get?.(schema.entity, recordId, { admin: true }) ?? current);
      if (
        !(await nativeFormActionAllowed(configured, {
          entity: schema.entity,
          idColumn: mapping.idColumn,
          recordId,
          readProvider,
          identity,
          available: actionFiltersAvailable,
          context: { website: portal.website },
        }))
      )
        fail('This action is unavailable for the selected record.', 403, 'FormActionNotEnabled');
    };
    if (stateAction.pipeline) {
      // The opportunity's stepname and salesstage and the note recording the update, in one write; the note is the
      // action's own write (no visitor permission on notes), as the legacy service creates it.
      const writes = pipelinePhaseWrites(schema.entity, body.pipeline, { metadata, store, schema });
      const { record } = await writeUnit(writeProvider, async (operations) => {
        ensureActionSource?.();
        await recheckAction();
        const updated = await operations.update(schema.entity, recordId, writes.update, identity);
        await operations.create(
          'annotation',
          {
            ...writes.note,
            objectid: { id: canonical(recordId), logical_name: canonical(schema.entity) },
            objecttypecode: canonical(schema.entity),
          },
          { ...identity, admin: true },
        );
        ensureActionSource?.();
        return { record: updated };
      });
      return {
        record,
        recordId: canonical(recordId),
        entity: schema.entity,
        operation: action,
        componentId: definition.id,
        outcome: { type: 'message', message: text(configured.SuccessMessage, stateAction.message), hideForm: false },
      };
    }
    const stateValues = nativeActionStateValues(schema.entity, action, { metadata, store, schema, row: current });
    if (!stateValues)
      fail('Native record actions require unambiguous state and status metadata', 501, 'FormActionStateUnresolved');
    const { record } = await writeUnit(writeProvider, async (operations) => {
      ensureActionSource?.();
      // Again inside the write: a concurrent action may have changed the state since the read.
      await recheckAction();
      ensureActionSource?.();
      // The close activity (incidentresolution, opportunityclose) and the state change commit together, as the
      // CloseIncident, WinOpportunity and LoseOpportunity messages do.
      // The message creates the activity itself: the visitor needs no table permission on the activity table.
      if (closeActivity)
        await operations.create(
          closeActivity.table,
          closeActivityValues(store, closeActivity, schema.entity, mapping, recordId),
          { ...identity, admin: true },
        );
      // Cancel Case first cancels the case's open and scheduled activities (the legacy CaseDataAdapter.Cancel).
      if (stateAction.cancelActivities)
        for (const activity of openRegardingActivities(store, schema.entity, recordId, metadata))
          await operations.update(activity.table, activity.id, activity.values, { ...identity, admin: true });
      const record = await operations.update(schema.entity, recordId, stateValues, identity);
      // Source staging can overlap an asynchronous update. The local transaction can still roll it back here.
      ensureActionSource?.();
      return { record };
    });
    const savedId = canonical(recordId),
      savedRecord = { ...current, ...record };
    const redirect = [1, 2].includes(Number(configured.OnComplete))
      ? redirectTarget(
          { adx_redirectwebpage: configured.RedirectWebpageId, adx_redirecturl: configured.RedirectUrl },
          { portal, recordId: savedId, record: savedRecord, requestUrl: pageUrl },
        )
      : null;
    return {
      record,
      recordId: savedId,
      entity: schema.entity,
      operation: action,
      componentId: definition.id,
      name: mapping.nameColumn ? (savedRecord[mapping.nameColumn] ?? null) : null,
      outcome: redirect
        ? { type: 'redirect', url: redirect }
        : {
            type: 'message',
            message: text(configured.SuccessMessage, stateActionMessage(action, stateAction)),
            hideForm: false,
          },
    };
  }
  if (
    kind === 'entityform' &&
    configuredActions.length &&
    !configuredActions.some((candidate) => candidate.Type === 'SubmitAction')
  )
    fail('Submitting fields is not configured for this native form', 403, 'FormSubmitNotEnabled');
  const formMetadata = (portal.records ?? []).filter(
    (row) =>
      ['basicformmetadata', 'advancedformmetadata'].includes(row.kind) &&
      formMetadataApplies(row) &&
      (canonical(portalField(row, 'entityform')) === canonical(definition.id) ||
        (schema.stepId && canonical(portalField(row, 'webformstep')) === canonical(schema.stepId))),
  );
  const choiceColumns = metadata?.entities?.[canonical(schema.entity)]?.fields ?? {};
  const effectiveFields = (schema.fields ?? [])
    .map((field) =>
      formChoiceField(
        field,
        choiceColumns[canonical(field.name)],
        globalChoices,
        language.lcid ?? language.defaultLcid,
      ),
    )
    .filter(
      (field) =>
        !(field.name === 'ownerid' && portalField(definition.metadata ?? {}, 'showownerfields', false) === false),
    )
    .map((field) => {
      const metadata = attributeMetadata(formMetadata, field.name);
      const immutable = create ? field.validForCreate === false : field.validForUpdate === false;
      return {
        // A FormXml-only rich text editor binding is a plain textarea without code component metadata (platform.mjs).
        ...formRichTextField(field, metadata),
        lookupStyle: Number(portalField(metadata ?? {}, 'controlstyle')) === 756150000 ? 'dropdown' : field.lookupStyle,
        required: Boolean(
          portalField(
            metadata ?? {},
            'fieldisrequired',
            portalField(metadata ?? {}, 'requiredfield', field.required),
          ) || truthy(portalField(componentMetadata, 'forceallfieldsrequired')),
        ),
        // Whether the form itself, not only the column, asks for a value.
        requiredByForm: [
          portalField(metadata ?? {}, 'fieldisrequired', portalField(metadata ?? {}, 'requiredfield')),
          portalField(componentMetadata, 'forceallfieldsrequired'),
        ].some(truthy),
        readOnly: immutable || portalField(metadata ?? {}, 'readonly', field.readOnly),
        prepopulateType: Number(portalField(metadata ?? {}, 'prepopulatetype')),
        pattern: portalField(metadata ?? {}, 'validationregularexpression') || field.pattern || null,
        patternMessage: text(portalField(metadata ?? {}, 'validationregularexpressionerrormessage'), ''),
        validationMessage: text(portalField(metadata ?? {}, 'validationerrormessage'), field.validationMessage ?? ''),
        rangeMessage: text(portalField(metadata ?? {}, 'rangevalidationerrormessage'), field.rangeMessage ?? ''),
        requiredMessage: text(portalField(metadata ?? {}, 'requiredfieldvalidationerrormessage'), ''),
        label: text(portalField(metadata ?? {}, 'label'), field.label ?? field.name),
        pcfField: pcfFieldOf(field, metadata),
        ...surveyFieldFacts(metadata, text),
      };
    });
  const fields = new Set(effectiveFields.map((field) => canonical(field.name)));
  const values = {};
  const changed = {};
  const lookupTargets = new Map();
  // Columns decoded from a field component's hidden input keep their exact numeric digits, as postback text does.
  const pcfDecoded = new Set();
  for (const [key, posted] of Object.entries(body.values)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) fail('Invalid native form field');
    let value;
    try {
      value = pcfFieldValue(posted, effectiveFields, key);
    } catch (error) {
      // The 500 page tells a developer nothing (recorded for text on a whole number of a basic edit form, two runs).
      if (error.code === 'FormFieldValueMalformed')
        diagnostic({
          code: 'FORM_COMPONENT_VALUE_MALFORMED',
          severity: 'error',
          form: definition.name ?? definition.id,
          table: schema.entity,
          column: canonical(key),
          message: `Form "${definition.name ?? definition.id}": the code component of column ${canonical(key)} of ${schema.entity} posted text that is no value of the column. Nothing is saved and the answer is the error page, without a reason, as on a hosted site.`,
        });
      throw error;
    }
    if (isPcfHiddenValue(posted)) {
      pcfDecoded.add(canonical(key));
      // Recorded (basic edit form, two runs): an empty text that a component posts is saved as null.
      if (kind === 'entityform' && !create && value === '') value = null;
    }
    const binding = key.endsWith('@odata.bind');
    const relation = binding ? mapping.relationships?.[key.slice(0, -11)] : null;
    const column = relation?.many === false ? canonical(relation.from) : canonical(key);
    if (!fields.has(column) || (binding && !relation))
      fail(`Field '${key}' is not bound to this native form`, 403, 'FormFieldNotBound');
    values[key] = value;
    if (binding) lookupTargets.set(column, relation.entity);
    changed[column] = binding
      ? value === null // NOSONAR: preserve lazy branch evaluation and coercion
        ? null
        : typeof value === 'string' // NOSONAR: preserve lazy branch evaluation and coercion
          ? lookupBindingId(value)
          : value
      : value;
  }
  // The providers retain table, relationship, plugin and validation checks. Reads
  // prevent an update form from being used to manufacture a missing record.
  const current = create ? {} : await formSaveRecord(kind, readProvider, schema.entity, mapping, recordId, identity);
  if (!current)
    fail(`Entity '${schema.entity}' With Id = ${canonical(recordId)} Does Not Exist`, 404, 'FormRecordNotFound');
  // A secured column the form read masked or null (column security of the reader, data.mjs get) and posted back unchanged
  // is no change: writing it would replace the stored value with its mask or with null.
  if (!create) {
    const rows = store.tableRows?.(mapping.logicalName) ?? [],
      stored = rows[store.rowIndex?.(mapping, rows, recordId) ?? -1];
    for (const column of Object.keys(changed)) {
      const read = current[column],
        posted = changed[column];
      const covered = isCoveredBySecurity((name) => store.fieldDefinition?.(mapping.logicalName, name), column);
      if (!stored || !covered || read === stored[column]) continue;
      if (!((empty(read) && empty(posted)) || String(scalar(read)) === String(scalar(posted)))) continue;
      delete changed[column];
      for (const name of Object.keys(values)) if (canonical(name) === column) delete values[name];
    }
  }
  const assigned = new Set();
  let currentContactAssociation = null;
  let contactRecord;
  let currentContactPartyAssociation = null;
  const associateCurrentUser = create && portalField(componentMetadata, 'associatecurrentportaluser', false) === true;
  const associationColumn = canonical(
    portalField(
      componentMetadata,
      'targetentityportaluserlookupattribute',
      portalField(componentMetadata, 'portaluserlookupattribute'),
    ),
  );
  // Is Activity Party: the contact becomes an activityparty row of the configured party list column, written with the
  // record. A visitor value posted for that column is replaced, as Set Value On Save replaces a posted value.
  if (
    associateCurrentUser &&
    portalField(componentMetadata, 'portaluserlookupattributeisactivityparty', false) === true
  ) {
    currentContactPartyAssociation = currentContactParty({
      entity: mapping.logicalName,
      column: associationColumn,
      definition:
        (canonical(schema.currentUserAssociationField?.name) === associationColumn
          ? schema.currentUserAssociationField
          : null) ??
        choiceColumns[associationColumn] ??
        store.fieldDefinition?.(mapping.logicalName, associationColumn),
      participationTypes: store.fieldDefinition?.('activityparty', 'participationtypemask'),
      identity,
    });
    try {
      currentContactPartyAssociation.partyMapping = store.resolveMapping('activityparty');
      currentContactPartyAssociation.contactMapping = store.resolveMapping('contact');
    } catch {
      fail(
        'Current-user activity party association requires the activityparty table',
        501,
        'FormUserAssociationUnresolved',
      );
    }
    // A provider that writes through the Web API (the live bridge) cannot create activityparty rows on their own: it
    // sends the party inside the record create as a deep insert, one atomic request.
    if (writeProvider.activityPartyDeepInsert === true)
      currentContactPartyAssociation.deepInsert = currentContactPartyDeepInsert(currentContactPartyAssociation, {
        activityMapping: mapping,
        partyMapping: currentContactPartyAssociation.partyMapping,
        contactMapping: currentContactPartyAssociation.contactMapping,
      });
    deleteColumnValues(values, mapping, associationColumn);
    // The column holds the current contact once saved (the party row, local or deep insert), so it counts as assigned by
    // the server for the required and read-only checks, as an on-save lookup does; it is not a record column value.
    changed[associationColumn] = currentContactPartyAssociation.contactId;
    assigned.add(associationColumn);
  } else if (associateCurrentUser) {
    const name = associationColumn;
    const attribute =
      effectiveFields.find((field) => canonical(field.name) === name) ?? schema.currentUserAssociationField;
    if (!name || !attribute || canonical(attribute.name) !== name || attribute.type !== 'lookup')
      fail('Current-user association requires an imported contact lookup column', 501, 'FormUserAssociationUnresolved');
    currentContactAssociation = {
      entity: canonical(mapping.logicalName),
      column: name,
      contactId: canonical(identity.contactId ?? identity.id),
    };
    formMetadata.push({
      adx_attributelogicalname: name,
      adx_setvalueonsave: true,
      adx_onsavetype: 100000002,
      adx_onsavefromattribute: 'contactid',
    });
  }
  // These values come from exported metadata and authenticated server context,
  // never from additional client columns. Lookup bindings also work upstream.
  for (const metadata of formMetadata.filter((row) => portalField(row, 'setvalueonsave', false) === true)) {
    const name = canonical(portalField(metadata, 'attributelogicalname'));
    const field =
      effectiveFields.find((candidate) => canonical(candidate.name) === name) ??
      schema.onSaveFields?.find((candidate) => canonical(candidate.name) === name) ??
      (canonical(schema.currentUserAssociationField?.name) === name ? schema.currentUserAssociationField : null);
    if (!field)
      fail(`On-save attribute '${name}' is absent in the selected form schema`, 501, 'FormSaveAttributeUnresolved');
    if (name === canonical(mapping.idColumn) || /^(uniqueidentifier|primarykey)$/i.test(field.dataverseType ?? ''))
      fail(`On-save unique identifier '${name}' is unsupported`, 501, 'FormSaveAttributeUnsupported');
    const type = Number(portalField(metadata, 'onsavetype'));
    let value, logical;
    if (type === 100000000) value = portalField(metadata, 'onsavevalue');
    else if (type === 100000001) value = now().toISOString();
    else if (type === 100000002) {
      const contactId = identity.contactId ?? identity.id;
      if (!contactId) fail('On-save current contact requires a signed-in identity', 401, 'FormSaveContactRequired');
      const attribute = canonical(portalField(metadata, 'onsavefromattribute'));
      if (!/^[a-z][a-z0-9_]*$/.test(attribute) || ['constructor', 'prototype', '__proto__'].includes(attribute))
        fail('On-save contact attribute is invalid', 501, 'FormSaveAttributeUnsupported');
      if (attribute === 'contactid') {
        value = contactId;
        logical = 'contact';
      } else {
        contactRecord ??= await readProvider.get('contact', contactId, identity);
        if (!contactRecord) fail('On-save current contact record is unavailable', 404, 'FormSaveContactNotFound');
        value = contactOnSaveValue(contactRecord, attribute, field, store);
        logical = value?.logical_name;
      }
    } else fail(`On-save type '${type}' is unsupported`, 501, 'FormSaveTypeUnsupported');
    if (value === undefined) fail(`On-save value for '${name}' is absent`, 501, 'FormSaveValueRequired');
    deleteColumnValues(values, mapping, name);
    if (field.type === 'lookup') {
      const targets = Object.entries(mapping.relationships ?? {}).filter(
        ([, relation]) =>
          relation.many === false && canonical(relation.from) === name && (!logical || relation.entity === logical),
      );
      // One navigation of a polymorphic lookup clears the column.
      if (!targets.length || (targets.length > 1 && !empty(scalar(value))))
        fail(`On-save lookup '${name}' has an unresolved navigation target`, 501, 'FormSaveLookupUnresolved');
      const [navigation, relation] = targets[0],
        target = store.resolveMapping(relation.entity),
        id = scalar(value);
      values[navigation + '@odata.bind'] = empty(id)
        ? null
        : `/${target.entitySet}(${encodeURIComponent(canonical(id))})`;
    } else {
      value = onSaveColumnValue(field, name, scalar(value), store.fieldDefinition?.(mapping.logicalName, name));
      values[field.name] = value;
    }
    changed[name] = scalar(value);
    assigned.add(name);
  }
  const submittedFiles = submittedFileColumns(body.fileColumns, effectiveFields, create, current);
  const fileColumns = submittedFiles.filter((file) => file.otherFile == null);
  const otherFiles = kind === 'entityform' ? submittedFiles.filter((file) => file.otherFile) : [];
  let removedFiles = [];
  const uploads = new Set(fileColumns.filter((file) => file.operation === 'upload').map((file) => file.field.name));
  const removals = new Set(fileColumns.filter((file) => file.operation === 'delete').map((file) => file.field.name));
  const validationErrors = [];
  const invalid = (field, code, message) => validationErrors.push({ field: field.name, code, message });
  let choiceRefusal = null;
  const postedLookups = new Map();
  // Recorded (basic edit form, signed-in contact, two runs): the server does not ask for a value of an application-required
  // column that a code component posted. A requirement of the form itself, an insert or multistep form and a visitor who
  // is not signed in are not recorded and keep the check.
  const requiredByColumnOnly = (field, key) =>
    kind === 'entityform' &&
    !create &&
    signedInForForm(identity) &&
    pcfDecoded.has(key) &&
    !field.requiredByForm &&
    String(store.fieldDefinition?.(mapping.logicalName, key)?.requiredLevel ?? field.requiredLevel).toLowerCase() ===
      'applicationrequired';
  for (const field of effectiveFields) {
    const key = canonical(field.name),
      hasChange = Object.hasOwn(changed, key),
      value = hasChange ? changed[key] : (current[field.name] ?? field.default);
    if (field.readOnly && hasChange && !assigned.has(key)) {
      const expected = scalar(current[field.name] ?? field.default);
      if (!(empty(expected) && empty(scalar(value))) && String(scalar(value)) !== String(expected))
        fail(`Field '${field.name}' is read-only in this native form`, 403, 'FormFieldReadOnly');
      deleteColumnValues(values, mapping, key);
    }
    const requiredEmpty =
      field.richText && !/<img\b/i.test(String(value ?? ''))
        ? empty(richTextRequiredText(value, validationWork))
        : removals.has(field.name) || ((empty(scalar(value)) || blankText(scalar(value))) && !uploads.has(field.name));
    if (
      field.required &&
      !field.hidden &&
      !field.readOnly &&
      requiredEmpty &&
      refusesEmptyRequired(field) &&
      !requiredByColumnOnly(field, key)
    )
      invalid(field, 'FormFieldRequired', field.requiredMessage || `${field.label} is a required field.`);
    // An unchanged lookup of an edit form is not checked: it is not written either.
    if (
      hasChange &&
      !field.readOnly &&
      !assigned.has(key) &&
      !empty(scalar(value)) &&
      nativeControlKind(field) === 'lookup' &&
      (create || comparable(current[field.name]) !== comparable(value))
    ) {
      const posted = postedLookupRecord(field, value, { target: lookupTargets.get(key), mapping, store });
      // ASP.NET event validation covers a rendered list; a hidden lookup posts hidden inputs, like a dialog's.
      if (
        posted &&
        field.lookupStyle === 'dropdown' &&
        !field.hidden &&
        !(await offersLookupOption(field, posted, {
          metadata,
          store,
          identity,
          website: portal.website,
          readProvider,
          insert: create,
          table: mapping.logicalName,
          shown: () =>
            shownLookupValue(field, {
              record: current,
              insert: create,
              row: attributeMetadata(formMetadata, field.name),
              params: query,
              componentMetadata,
              fields: effectiveFields,
              mapping,
              store,
              readProvider,
              identity,
              now: now(),
            }),
        }))
      )
        fail(EVENT_VALIDATION, 500, 'FormEventValidationInvalid');
      if (posted) postedLookups.set(key, posted);
    }
    // Native format CustomValidators are server-side, unlike the Web API's
    // JSON type checks. Validate before invoking either local or live providers.
    // Preserve a malformed numeric textbox as text so it cannot become JSON null.
    if (hasChange && !empty(value) && !field.hidden && !field.readOnly) {
      const control = nativeControlKind(field);
      // Native lists validate posted values against the exported options, before
      // invoking Dataverse. The Web API may accept unlisted integer values.
      if (control === 'picklist' && !acceptsFormChoice(field, value))
        fail(EVENT_VALIDATION, 500, 'FormEventValidationInvalid');
      // A choices control posts its selection in a hidden input: Dataverse refuses a value outside the column's options
      // once the form's validators pass, and sends no message to the pipeline (hosted F2: no Update reached stage 10).
      const rejectedChoice = control === 'multiselect' ? rejectedFormChoices(field, value) : null;
      if (rejectedChoice != null && !choiceRefusal) {
        choiceRefusal = new DataError(
          `A validation error occurred. The value ${rejectedChoice} of '${field.name}' on record of type '${schema.entity}' is outside the valid range. Accepted Values: ${field.options.map((option) => option.value).join(',')}`,
          400,
          'PicklistValueOutOfRange',
          { innerCode: '0x8004431a', value: rejectedChoice },
        );
        // The refusal is Dataverse's answer to the write: a basic form shows it as a failed save.
        choiceRefusal.nativeFormWriteFailure = true;
      }
      if (control === 'email' && (typeof value !== 'string' || !/^[^\s@<>]+@[^\s@<>]+$/.test(value)))
        invalid(field, 'FormFieldInvalid', field.validationMessage || `${field.label} must be a valid email address.`);
      // A native text control posts a string; the server-assigned on-save values are exempt. Email is checked above.
      if (['text', 'textarea'].includes(control) && !assigned.has(key) && typeof value !== 'string')
        invalid(field, 'FormFieldInvalid', field.validationMessage || `${field.label} must be text.`);
      if (['integer', 'decimal', 'double', 'money'].includes(control)) {
        const number = typeof value === 'number' ? value : Number.NaN;
        const exact = (nativePostback || pcfDecoded.has(key)) && isExactNumeric(value) ? decimalParts(value) : null;
        const valid = exact
          ? control !== 'double' && (control !== 'integer' || exact.scale === 0)
          : Number.isFinite(number) && (control !== 'integer' || Number.isInteger(number));
        // The native validators' copy is in the page language of the rendered field (nativeNumberLocales).
        const copyLocale = nativeNumberLocales?.get(field.name);
        if (!valid)
          invalid(
            field,
            'FormFieldInvalid',
            field.validationMessage || nativeNumberFormatMessage(field, copyLocale, control),
          );
        // A bound the exported metadata omits beside a configured one is the column type's supported limit.
        const [minimum, maximum] = nativeRangeBounds(field);
        if (
          (minimum != null || maximum != null) &&
          (!valid ||
            (minimum != null && (exact ? compareNumeric(value, minimum) < 0 : number < Number(minimum))) ||
            (maximum != null && (exact ? compareNumeric(value, maximum) > 0 : number > Number(maximum))))
        )
          invalid(field, 'FormFieldOutOfRange', field.rangeMessage || nativeRangeMessage(field, copyLocale));
      }
      if (control === 'boolean' && typeof value !== 'boolean')
        invalid(field, 'FormFieldInvalid', field.validationMessage || `${field.label} must be a valid Boolean value.`);
      if (control === 'datetime') {
        // Native DateFormatValidator consumes the round-trip hidden control,
        // not the Web API's ISO date/date-time literals. Server-assigned on-save
        // dates have already been typed and do not come from that control.
        const behavior = field.dateTimeBehavior ?? field.behavior ?? (nativeDateOnly(field) ? 'DateOnly' : 'UserLocal');
        const { unknownCode } = assigned.has(key) || behavior !== 'UserLocal' ? {} : timeZone;
        if (unknownCode) {
          const message = `Unable to find TimeZoneDefinition with time zone code ${unknownCode}`;
          invalid(field, 'FormFieldInvalid', message);
          continue;
        }
        const saved = assigned.has(key) ? parseDateValue(value) && value : postedDate(value, behavior, timeZone);
        if (typeof value !== 'string' || !saved)
          invalid(field, 'FormFieldInvalid', field.validationMessage || dateFormatMessage(field.label));
        else if (saved !== value)
          values[Object.keys(values).find((name) => canonical(name) === key) ?? field.name] = saved;
      }
    }
    // Server-side counterparts of the native regular-expression and length validators.
    if (hasChange && !empty(value) && typeof value === 'string') {
      if (field.pattern) {
        let expression;
        try {
          expression = new RegExp(field.pattern);
        } catch {
          fail(
            `Field '${field.name}' has an invalid exported validation expression`,
            501,
            'FormValidationExpressionInvalid',
          );
        }
        const match = expression.exec(value);
        if (/* NOSONAR */ !match || match[0] !== value)
          // NOSONAR: retain the existing falsy-value guard and short circuit
          invalid(field, 'FormFieldInvalid', field.patternMessage || `${field.label} is not valid.`);
      }
      if (field.maxLength && !field.richText && value.length > Number(field.maxLength))
        invalid(
          field,
          'FormFieldTooLong',
          `${field.label} exceeds the maximum length of ${field.maxLength} characters.`,
        );
    }
  }
  // Recorded (basic form, signed-in contact, two runs): a hosted site checks a constant sum in the page's script only. A
  // multistep form and a visitor who is not signed in are not recorded and keep the check.
  const sumUnchecked = kind === 'entityform' && signedInForForm(identity);
  for (const error of surveyGroupErrors(effectiveFields, (field) => {
    const key = canonical(field.name);
    return Object.hasOwn(changed, key) ? changed[key] : (current[field.name] ?? field.default);
  })) {
    if (!sumUnchecked || error.code !== 'FormConstantSumInvalid') {
      validationErrors.push(error);
      continue;
    }
    diagnostic({
      code: 'FORM_CONSTANT_SUM_NOT_CHECKED',
      severity: 'warning',
      form: definition.name ?? definition.id,
      table: schema.entity,
      column: error.field,
      message: `Form "${definition.name ?? definition.id}": the posted numbers of a constant sum group of ${schema.entity} do not have the total that the group asks for. A hosted site checks the total in the page's script only and saves what is posted without it; so does this simulator. Check the total in a plug-in or a flow if the data needs it.`,
    });
  }
  if (effectiveFields.some((field) => field.controlStyle === GEOLOCATION_STYLE))
    diagnostic({
      code: 'FORM_GEOLOCATION_VALIDATOR_HOSTED',
      severity: 'warning',
      component: kind,
      form: definition.name ?? definition.id,
      message:
        'Single Line of Text as Geolocation Lookup Validator checks the text with the Bing Maps service of the hosted site; the local form saves it unvalidated.',
    });
  if (validationErrors.length)
    throw new DataError(validationErrors[0].message, 400, validationErrors[0].code, { validationErrors });
  if (choiceRefusal) throw choiceRefusal;
  const createDialog =
    create && kind === 'entityform' && FORM_DIALOG.test(new URL(pageUrl ?? '/', 'http://localhost/').pathname);
  // Native reference parameters (refentity/refid/refrel) relate a created child
  // to its subgrid parent; Set Entity Reference metadata does the same from a query parameter.
  const relateAfterCreate = [];
  // The parent of a one-to-many relationship that the address of a basic form names: { entity, id, navigation }.
  let pageParent = null;
  let refusedLink = null;
  if (create) {
    const references = [];
    if (query.refentity && query.refid && query.refrel)
      references.push({
        entity: canonical(query.refentity),
        id: canonical(query.refid),
        relationship: query.refrel,
        role: query.refrelrole,
        pageParent: kind === 'entityform',
      });
    if (truthy(portalField(componentMetadata, 'setentityreference'))) {
      const sourceType = Number(portalField(componentMetadata, 'referenceentitysourcetype') ?? 756150000);
      const parameter = portalField(componentMetadata, 'referencequerystringname');
      const entity = canonical(portalField(componentMetadata, 'referenceentitylogicalname'));
      if (sourceType === 756150000 && parameter && entity && query[parameter]) {
        let referenceId = query[parameter];
        if (portalField(componentMetadata, 'referencequerystringisprimarykey') === false) {
          const attribute = portalField(componentMetadata, 'referencequeryattributelogicalname');
          if (!/^[a-z_]\w*$/i.test(attribute ?? ''))
            fail('Entity reference query attribute is invalid', 501, 'FormReferenceUnresolved');
          const targetMapping = store.resolveMapping(entity);
          const found = await readProvider.query(
            entity,
            { $filter: `${attribute} eq '${String(referenceId).replaceAll("'", "''")}'`, $top: 1 },
            identity,
          );
          referenceId = found.value?.[0]?.[targetMapping.idColumn];
        }
        if (referenceId)
          references.push({
            entity,
            id: canonical(referenceId),
            relationship: portalField(componentMetadata, 'referenceentityrelationshipname'),
            lookup: portalField(componentMetadata, 'referencetargetlookupattributelogicalname'),
          });
      }
    }
    for (const reference of references) {
      const lookup = Object.entries(mapping.relationships ?? {}).find(
        ([, relation]) =>
          relation.many === false &&
          relation.entity === reference.entity &&
          (reference.lookup
            ? canonical(relation.from) === canonical(reference.lookup)
            : relation.schemaName === reference.relationship),
      );
      if (lookup) {
        // The parent of the reference is the column's one value: a value the form posted for the same lookup, for another
        // table of a polymorphic one included, would reach the create beside it.
        deleteColumnValues(values, mapping, canonical(lookup[1].from));
        // A basic form, in a subgrid's create dialog or on a page, checks the parent that the visitor chose and saves the one
        // of its address (recorded 2026-12-24, two runs). A multistep form is not recorded.
        // Set Entity Reference metadata beside it is not recorded and sends no Associate.
        pageParent = reference.pageParent ? pageParentOf(store, reference, canonical(schema.entity)) : null;
        if (!pageParent) postedLookups.delete(canonical(lookup[1].from));
        values[`${lookup[0]}@odata.bind`] =
          `/${store.resolveMapping(reference.entity).entitySet}(${encodeURIComponent(reference.id)})`;
        continue;
      }
      const parentMapping = store.resolveMapping(reference.entity);
      const parentNavigation = Object.entries(parentMapping.relationships ?? {}).find(
        ([name, relation]) =>
          relation.many &&
          relation.intersect &&
          (name === reference.relationship || relation.schemaName === reference.relationship) &&
          relation.entity === canonical(schema.entity),
      );
      if (!parentNavigation)
        fail(`Reference relationship '${reference.relationship}' is not mapped`, 501, 'FormReferenceUnresolved');
      // Set Entity Reference beside the parent of the address, as above: that parent gets no Associate.
      pageParent = null;
      relateAfterCreate.push({
        entity: reference.entity,
        id: reference.id,
        navigation: parentNavigation[0],
        // The rights of a new row that Parent scope reaches only by this link are recorded for the create dialog alone.
        createdRow: createDialog && reference.pageParent === true,
      });
    }
  }
  // Attach file: one annotation per uploaded file, as native forms store notes. Every file
  // is checked before anything is written.
  // A staged note id comes only from the runtime's own upload staging (the native postback adapter, or stagedAttachments
  // beside a JSON submission, which itself names files by their content alone).
  const posted = (Array.isArray(body.attachments) ? body.attachments : []).map((file) =>
    nativePostback || !file || typeof file !== 'object'
      ? file
      : { name: file.name, type: file.type, content: file.content },
  );
  const attachments = [...posted, ...stagedAttachments];
  const attachmentsEnabled = truthy(portalField(componentMetadata, 'attachfile'));
  // Without the rights for it the control is not rendered and Required does not apply (formAttachmentAllowed).
  const attachmentAllowed = !attachmentsEnabled || formAttachmentAllowed(store, identity, schema.entity, recordId);
  const attachmentLimit = formAttachmentLimit(componentMetadata);
  const attachmentRequired = attachmentAllowed && truthy(portalField(componentMetadata, 'attachfilerequired'));
  const attachmentValidation = {
    count: attachments.length,
    limit: attachmentLimit,
    required: attachmentRequired,
    component: componentMetadata,
    text,
  };
  const notes = [],
    cloudUploads = [];
  let cloudStore = null;
  if (attachments.length) {
    if (!attachmentsEnabled) fail('This native form does not accept attachments', 403, 'FormAttachmentNotEnabled');
    // Advanced form steps name multiple files with their own column (adx_allowmultiplefiles), as the markup reads it.
    const multiple =
      portalField(componentMetadata, 'attachfileallowmultiple') ?? portalField(componentMetadata, 'allowmultiplefiles');
    if (!truthy(multiple) && attachments.length > 1)
      fail('This native form accepts one attachment', 400, 'FormAttachmentInvalid');
    // A staged note (InitializeFileUpload with a regarding record) belongs to the record its upload named.
    if (
      attachments.some(
        (file) =>
          file?.noteId &&
          (create ||
            !recordId ||
            canonical(file.regarding?.id) !== canonical(recordId) ||
            canonical(file.regarding?.entity) !== canonical(schema.entity)),
      )
    )
      fail('A staged attachment belongs to another record.', 400, 'FormAttachmentInvalid');
  }
  // The staged notes this postback saves are its new files, not existing ones.
  const stagedNoteIds = attachments.filter((file) => file?.noteId).map((file) => file.noteId);
  if (attachmentsEnabled && (create || attachments.length > attachmentLimit))
    validateFormAttachmentCount({ ...attachmentValidation, existing: 0 });
  if (attachments.length) {
    const annotationMapping = store.resolveMapping('annotation');
    // The form location selects Dataverse or the configured storage route. Older exports with no location
    // keep the site-level behavior. The cloud note carries { Name, Type, Size, Url } as before.
    const location = String(portalField(componentMetadata, 'attachfilestoragelocation') ?? '').trim();
    if (location && !['756150000', '756150001'].includes(location))
      fail('The form attachment storage location is unsupported.', 501, 'FormAttachmentLocationUnsupported');
    const container = formAttachmentInDataverse(portal, componentMetadata)
      ? null
      : attachmentContainer(portal, componentMetadata);
    if (container) {
      try {
        cloudStore = cloudAttachments?.() ?? null;
        if (!cloudStore)
          throw Object.assign(
            new Error(
              'Storage route portalCloudAttachments is not configured; set providers.routes.portalCloudAttachments.',
            ),
            { diagnostic: 'PROVIDER_ROUTE_MISSING' },
          );
      } catch (error) {
        const code = error.diagnostic ?? 'PROVIDER_ROUTE_MISSING';
        diagnostic({
          code,
          severity: 'error',
          form: componentId,
          message: `Cloud storage is selected, but the attachment cannot be stored: ${error.message}`,
        });
        fail(`The attachment cannot be stored in cloud storage: ${error.message}`, 500, code);
      }
    }
    const objectBinding = Object.entries(annotationMapping.relationships ?? {}).find(
      ([, relation]) =>
        relation.many === false && relation.from === 'objectid' && relation.entity === canonical(schema.entity),
    );
    for (const file of attachments) {
      if (!file || typeof file.name !== 'string' || typeof file.content !== 'string')
        fail('Attachment requires a name and base64 content', 400, 'FormAttachmentInvalid');
      const size = Buffer.from(file.content, 'base64').length;
      const problem = formAttachmentFileProblem(componentMetadata, { name: file.name, type: file.type, size }, text);
      if (problem)
        throw new DataError(problem.message, 400, problem.code, {
          validationErrors: [{ field: 'AttachFile', ...problem }],
        });
      const placeholder = cloudStore
        ? { key: cloudKey(container, file.name), type: String(file.type || 'application/octet-stream') }
        : null;
      if (placeholder) cloudUploads.push({ ...placeholder, content: file.content });
      const stored = placeholder
        ? Buffer.from(JSON.stringify({ Name: file.name, Type: placeholder.type, Size: size, Url: placeholder.key }))
        : null;
      const content = stored
        ? {
            filename: `${file.name}.txt`.slice(0, 255),
            mimetype: 'text/plain',
            documentbody: stored.toString('base64'),
            filesize: stored.length,
          }
        : {
            filename: file.name.slice(0, 255),
            mimetype: String(file.type || 'application/octet-stream').slice(0, 255),
            documentbody: file.content,
            filesize: size,
          };
      const regarding = (savedId) => ({
        objecttypecode: schema.entity,
        ...(objectBinding
          ? { [`${objectBinding[0]}@odata.bind`]: `/${mapping.entitySet}(${savedId})` }
          : { objectid: { id: savedId, logical_name: schema.entity } }),
      });
      // A staged note already carries its subject and text (InitializeFileUpload). The upload wrote the file into it, so
      // the save names its record alone (recorded 2026-12-24, two runs); a note without its file takes it here.
      if (file.noteId)
        notes.push({
          id: canonical(file.noteId),
          linkOnly: Boolean(file.stored),
          values: (savedId) => (file.stored ? regarding(savedId) : { ...content, isdocument: true }),
        });
      else
        notes.push({
          values: (savedId) => ({
            subject: attachmentNoteSubject(now(), identity),
            notetext: notesFilter(portal),
            ...content,
            ...regarding(savedId),
          }),
        });
    }
  }
  // An update writes only the posted columns whose value differs from the stored one: an unchanged column is not in the
  // Update Target, so a step filtered on it does not run. Hosted (2026-12-05): an edit form posting an unchanged lookup
  // saved although a PreOperation Update step filtered on that lookup rejects every Target carrying it. An unchanged
  // name was not sent either (recorded 2026-12-24, two runs, on a form with a file column). Only a set, unchanged lookup
  // or single line of text is evidenced: every other column (numbers, money, dates, Booleans, choices) and an empty one
  // stay in the Target, so a currency column's base value is computed and a never-stored column posted empty is written
  // null. On-save values are always written.
  if (!create) {
    const isLine = ({ name }) => store.fieldDefinition?.(mapping.logicalName, name)?.dataverseType === 'nvarchar';
    const comparedColumns = new Set(
      effectiveFields
        .filter((field) => field.type === 'lookup' || (!field.richText && isLine(field)))
        .map((field) => canonical(field.name)),
    );
    for (const key of Object.keys(values)) {
      const relation = key.endsWith('@odata.bind') ? mapping.relationships?.[key.slice(0, -11)] : null,
        column = canonical(relation?.from ?? key);
      if (assigned.has(column) || !Object.hasOwn(changed, column)) continue;
      if (relation?.many !== false && !comparedColumns.has(column)) continue;
      const stored = current[column],
        posted = changed[column];
      // An empty column (stored or posted) is always written: only an unchanged set value was observed.
      if (!empty(scalar(stored)) && !empty(scalar(posted)) && comparable(stored) === comparable(posted))
        delete values[key];
    }
  }
  // The messages of an insert save are recorded for the basic form; the live site sends its own.
  const recordedInsert = create && kind === 'entityform' && readProvider.sendsFormReadMessages === true;
  await requirePostedLookups(postedLookups.values(), { store, identity, readProvider, sendsReads: recordedInsert });
  if (recordedInsert && pageParent) {
    await readPageParent(pageParent, { store, identity, readProvider });
    assertPageParent(pageParent, canonical(schema.entity), { store, identity, observed });
  }
  if (recordedInsert) nameEmptyLookups(values, { fields: effectiveFields, assigned, mapping });
  // The record, its reference associations and its notes are written as one unit: a failure
  // in any of them (a table permission, a plugin, the provider) leaves none of them saved.
  // A directly unresolved source edge can be rejected before any write. Branches
  // depend on the saved row, including plugin changes, so resolve those inside
  // the provider's existing write unit before changing the session history.
  if (session) checkForwardFormStep(session, schema, requiredAdvancedFormStep(portal, formSchema, schema.nextStepId));
  // Store cloud bytes first and remove attempted blobs if either storage or the record write fails.
  const save = async (operations) => {
    if (session) sessions.checkCurrent?.(session, singleRecord);
    // Only a basic form's save is recorded; a multistep step keeps its local answer.
    if (kind === 'entityform')
      assertApplicationUserColumns(operations, {
        create,
        values,
        current,
        changed,
        mapping,
        schema,
        recordId,
        identity,
        form: definition.name ?? definition.id,
        diagnostic,
      });
    if (attachmentsEnabled && !create && (attachmentRequired || attachments.length)) {
      const existing = await formAttachmentCount(readProvider, identity, schema.entity, recordId, {
        exclude: stagedNoteIds,
      });
      validateFormAttachmentCount({ ...attachmentValidation, existing });
    }
    // A local store writes the current contact's activity party inside the record create (data.mjs), with the owner's
    // party, and the create's Target names it; a provider that does not take the association gets the party row after.
    let partyTaken = false;
    const partyScope = currentContactPartyScope(currentContactPartyAssociation, mapping, () => {
      partyTaken = true;
    });
    // The files come first (recorded 2026-12-24, two runs, on a basic form with a file column); an insert has none.
    removedFiles = await deleteOtherFiles(operations, otherFiles, { entity: schema.entity, identity });
    await writeFileColumns(operations, fileColumns, { entity: schema.entity, id: recordId, identity });
    const record = create
      ? await withNativeFormContactAssociation(currentContactAssociation ?? partyScope, () =>
          operations.create(
            schema.entity,
            currentContactPartyAssociation?.deepInsert
              ? { ...values, ...currentContactPartyAssociation.deepInsert }
              : values,
            kind === 'entityform' && !createDialog ? { ...identity, basicForm: true } : identity,
          ),
        )
      : await operations.update(schema.entity, recordId, values, identity);
    const savedId = canonical(record?.[mapping.idColumn] ?? recordId);
    // The party row is the platform's part of the record create, not a visitor write: the record create carried the
    // visitor's permission check, and the current-contact stamp skips Append/Append To as the lookup association does.
    if (partyScope && !partyTaken)
      await operations.create(
        'activityparty',
        currentContactPartyRow(currentContactPartyAssociation, savedId, {
          activityMapping: mapping,
          partyMapping: currentContactPartyAssociation.partyMapping,
          contactMapping: currentContactPartyAssociation.contactMapping,
        }),
        SYSTEM_PARTY_WRITE,
      );
    if (pageParent?.navigation)
      refusedLink = await operations.link?.(pageParent.entity, pageParent.id, pageParent.navigation, savedId, identity);
    await saveRelations(operations, relateAfterCreate, savedId, identity);
    await saveNotes(operations, notes, savedId, { store, identity });
    const savedRecord = { ...current, ...record };
    let advanced = null;
    if (session) {
      const next = await nextAdvancedFormStep(
        portal,
        formSchema,
        schema.nextStepId,
        { ...schema, recordId: savedId, record: savedRecord },
        { definition, query, readProvider, store, identity, session },
      );
      checkForwardFormStep(session, schema, next);
      advanced = await stageFormProgress(sessions, session, schema, next, savedId, savedRecord, {
        portal,
        pageUrl,
        startNew,
        singleRecord,
        text,
        sessionRow,
      });
    }
    return { record, savedRecord, savedId, advanced };
  };
  const { record, savedRecord, savedId, advanced } = await withFormCloudUploads(
    cloudStore,
    cloudUploads,
    () =>
      writeUnit(writeProvider, save).catch((error) => {
        noteFormPage(error, { kind, pageUrl, identity });
        if (kind === 'entityform' && error.columnSecurity) withDisplayNames(error, store);
        throw createDialog ? dialogRefusal(error, observed) : error;
      }),
    diagnostic,
  );
  reportRefusedLink(refusedLink, {
    relationship: query.refrel,
    component: kind,
    form: definition.name ?? definition.id,
    entity: canonical(schema.entity),
    diagnostic,
  });
  for (const { column, id } of removedFiles)
    diagnostic({
      code: 'FORM_FILE_OF_ANOTHER_ROW_DELETED',
      severity: 'warning',
      form: componentId,
      message: `The form was saved for ${schema.entity} ${recordId}, but it deleted the file in '${column}' of ${schema.entity} ${id}. The hosted form follows the file id that the page posts in ${column}hidden_file_id, not the edited row. A visitor can change that value, so give Write and Delete only on the rows whose files the visitor may delete.`,
    });
  const hidden = create && store.hiddenCreateFinding(mapping, savedId, identity);
  if (hidden) diagnostic(hidden);
  // Outcome: success message, redirect, or the next multistep step.
  let outcome;
  if (advanced) {
    if (sessions.publish) sessions.publish(session, advanced.progress);
    else Object.assign(session, advanced.progress);
    outcome = advanced.outcome;
    if (nativePostback && outcome.type === 'message') {
      const target = new URL(requestUrl ?? pageUrl, 'http://localhost/');
      target.searchParams.set('msg', 'success');
      target.searchParams.set('stepid', schema.stepId);
      if (startNew) target.searchParams.set('sessionid', session.id);
      else target.searchParams.delete('sessionid');
      outcome = { type: 'redirect', url: target.pathname + target.search };
    }
  } else {
    const settings = (() => {
      try {
        return JSON.parse(portalField(componentMetadata, 'settings') || '{}');
      } catch {
        return {};
      }
    })();
    const submitAction = (settings.Actions ?? []).find((candidate) => candidate.Type === 'SubmitAction');
    const onSuccess = Number(portalField(componentMetadata, 'onsuccess') ?? 756150000);
    if (onSuccess === 756150001) {
      const url = redirectTarget(componentMetadata, {
        portal,
        recordId: savedId,
        record: savedRecord,
        requestUrl: pageUrl,
      });
      // A redirect without a resolvable target re-renders the page (native traces the error).
      outcome = url ? { type: 'redirect', url } : { type: 'none' };
    } else
      outcome = {
        type: 'message',
        message:
          text(portalField(componentMetadata, 'successmessage'), '') ||
          text(submitAction?.SuccessMessage, '') ||
          'Submission completed successfully.',
        hideForm: portalField(componentMetadata, 'hideformonsuccess') !== false,
      };
  }
  const primaryName = mapping.nameColumn;
  return {
    record,
    recordId: savedId,
    entity: schema.entity,
    operation: create ? 'create' : 'update',
    componentId: definition.id,
    stepId: schema.stepId ?? null,
    sessionId: session?.id ?? null,
    name: primaryName ? (record?.[primaryName] ?? null) : null,
    outcome,
  };
}

/**
 * A create (insert) form renders for an identity holding a Create table permission of any
 * scope on its table; without one the platform shows its create access-denied message in
 * place of the form.
 */
export function formCreateAllowed(store, entity, identity = {}) {
  if (typeof store?.rules !== 'function' || identity.admin || store.state?.settings?.permissionMode === 'permissive')
    return true;
  return store.rules(store.resolveMapping(entity).logicalName, 'create', throughForm(identity)).length > 0;
}
