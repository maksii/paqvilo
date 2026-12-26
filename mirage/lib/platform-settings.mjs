import { organizationRecord } from './organization-context.mjs';
import { DataError } from './data-error.mjs';
import { requiresWindow } from './dataverse-standard.mjs';
import { parseDateValue } from './dataverse-values.mjs';
import { withoutEvidence } from './merge-settings.mjs';
import { organizationXmlSetting } from './organization-settings.mjs';
import { PLATFORM_SETTINGS, validatePlatformOverrides } from './platform-setting-definitions.mjs';

// The definitions and their validation live in platform-setting-definitions.mjs, which the settings contract loads alone.
export { validatePlatformOverrides };

// The number a setting of the organization has in its text, or null for a text that is none it takes.
function settingNumber({ min, max }, text) {
  const value = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}
/** The name of the first of these settings (organization-settings.mjs) whose value it does not take, or undefined. */
export const wrongOrganizationSetting = (settings) =>
  PLATFORM_SETTINGS.find((d) => {
    const written = d.orgDbOrgSetting && settings.get(d.key.toLowerCase());
    return written && settingNumber(d, written.text.trim()) === null;
  })?.key;

export function platformSettingEntries(state) {
  const overrides = validatePlatformOverrides(state.simulator?.platformOverrides);
  // A state that an earlier version saved can still have the text.
  const configured = withoutEvidence(state.simulator?.platformDefaults ?? {});
  validatePlatformOverrides(configured);
  const org = organizationRecord(state) ?? {};
  const orgValue = (d) => {
    const text = d.orgDbOrgSetting ? organizationXmlSetting(state, d.key) : undefined;
    if (text === undefined) return undefined;
    const value = settingNumber(d, text);
    if (value === null) throw new DataError('Invalid organization setting ' + d.key, 400, 'InvalidPlatformSetting');
    return value;
  };
  return PLATFORM_SETTINGS.map((d) => {
    const orgDbOrgValue = orgValue(d);
    const local = Object.hasOwn(overrides, d.key),
      catalogued = Object.hasOwn(configured, d.key),
      fromOrganization =
        orgDbOrgValue !== undefined || (d.column && Object.hasOwn(org, d.column) && org[d.column] != null),
      fromSetting = d.stateSetting && state.settings?.[d.stateSetting] != null;
    let source;
    if (catalogued) source = configured[d.key];
    else if (fromOrganization) source = orgDbOrgValue ?? org[d.column];
    else if (fromSetting) source = state.settings[d.stateSetting];
    else source = d.defaultValue;
    const settingOrigin = () => {
      if (local) return 'Instance override';
      if (catalogued) return 'Catalogue';
      if (fromOrganization) return 'Organization row';
      if (fromSetting) return 'Existing simulator setting';
      return 'Default / not configured';
    };
    return {
      ...d,
      sourceValue: source,
      value: local ? overrides[d.key] : source,
      overridden: local,
      origin: settingOrigin(),
      ...(catalogued ? { source: 'catalogue' } : {}),
    };
  });
}
export const platformValues = (state) => Object.fromEntries(platformSettingEntries(state).map((d) => [d.key, d.value]));
/** The value an administrator (first) or the project gives a platform setting, or undefined when neither does. */
export function configuredPlatformValue(state, key) {
  const { platformOverrides, platformDefaults } = state?.simulator ?? {};
  const source = [platformOverrides, platformDefaults].find((values) => values && Object.hasOwn(values, key));
  return source?.[key];
}
const settingColumns = new Map(PLATFORM_SETTINGS.map((setting) => [setting.key, setting.column]));
/** The effective value of a setting that has an organization column, or undefined: configured, else the organization row. */
export const organizationSetting = (store, key) =>
  configuredPlatformValue(store?.state, key) ?? organizationRecord(store)?.[settingColumns.get(key)] ?? undefined;
/** The FetchXML limits of a query (fetchxml-engine.mjs planFetch) from the values of platformValues. */
export const fetchLimitsOf = (platform) => ({
  links: platform.QueryLinkEntityLimit,
  linksAndFilters: platform.FetchLinkAndFilterLimit,
  conditionsAndLinks: platform.FetchConditionLimit,
  aggregateRecords: platform.AggregateQueryRecordLimit,
  linkDepth: platform.FetchLinkDepth,
});
// A file whose extension the organization blocks is refused with the platform's attachment text (live cov6-writes
// writes.r6-note-blocked-extension, .upper: .exe and .EXE notes).
const blockedAttachment = () =>
  new DataError(
    'The attachment is either not a valid type or is too large. It cannot be uploaded or downloaded.',
    400,
    'AttachmentTypeBlocked',
    { innerCode: '0x80043e09' },
  );
const settingList = (value) =>
  String(value ?? '')
    .split(/[;,\s]+/)
    .map((s) => s.toLowerCase().replace(/^\./, ''))
    .filter(Boolean);
const withoutTrailingDots = (name) => {
  let end = name.length;
  while (end > 0 && '. '.includes(name[end - 1])) end -= 1;
  return name.slice(0, end);
};
const DEFAULT_STREAM = '::$data';
/** Whether a file name ends with the name of the default stream of Windows, which opens `x.exe::$DATA` as `x.exe`. */
export const namesDefaultStream = (filename) =>
  String(filename ?? '')
    .toLowerCase()
    .endsWith(DEFAULT_STREAM);
/**
 * Stores a new name of a note without its colons: Dataverse takes the note `x.exe::$DATA` and keeps `x.exe$DATA`
 * (recorded 2026-12-24, two runs, with this one name).
 */
export function storeNoteName(entity, row, previous = null) {
  if (entity !== 'annotation' || typeof row.filename !== 'string' || row.filename === previous?.filename) return;
  row.filename = row.filename.replaceAll(':', '');
}
/**
 * The extension by which the organization blocks a file name, in lower case without the dot; empty when it has none.
 * Trailing dots and spaces do not count (recorded 2026-12-24 for a note, two runs). Nor does `::$DATA`, a safeguard of
 * Mirage for file columns and the attachments of activities, not recorded.
 */
export function attachmentExtension(filename) {
  let name = withoutTrailingDots(
    String(filename ?? '')
      .toLowerCase()
      .split(/[\\/]/)
      .findLast(Boolean) ?? '',
  );
  if (namesDefaultStream(name)) name = withoutTrailingDots(name.slice(0, -DEFAULT_STREAM.length));
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1);
}
/** Refuses a file name whose extension, in any case, is in the organization's BlockedAttachments setting. */
export function assertExtensionAllowed(state, filename) {
  const extension = attachmentExtension(filename);
  if (extension && settingList(platformValues(state).BlockedAttachments).includes(extension)) throw blockedAttachment();
}
export function assertAttachmentPolicy(state, entity, row, changes = row) {
  if (
    !['annotation', 'activitymimeattachment'].includes(entity) ||
    !['filename', 'mimetype', 'documentbody', 'body'].some((k) => Object.hasOwn(changes, k))
  )
    return;
  const p = platformValues(state),
    body = row[entity === 'annotation' ? 'documentbody' : 'body'];
  if (body == null && !row.filename) return;
  const mime = String(row.mimetype ?? 'application/octet-stream')
    .toLowerCase()
    .split(';')[0]
    .trim();
  assertExtensionAllowed(state, row.filename);
  const allowed = settingList(p.AllowedMimeTypes);
  if (settingList(p.BlockedMimeTypes).includes(mime) || (allowed.length && !allowed.includes(mime)))
    throw new DataError('Attachment MIME type is blocked by the organization.', 400, 'AttachmentTypeBlocked');
  if (typeof body === 'string') assertAttachmentSize(state, Buffer.byteLength(body, 'utf8'));
}
/** The platform keeps filesize, the decoded length of the attached file (live gaps notes.annotation-attachment.read: 5). */
export function stampAttachmentSize(entity, row, changes = row) {
  const column = { annotation: 'documentbody', activitymimeattachment: 'body' }[entity];
  if (!column || typeof changes[column] !== 'string' || changes.filesize != null) return;
  row.filesize = Buffer.byteLength(changes[column], 'base64');
}
// The one attachment size rule for annotation documentbody and activitymimeattachment body, whichever path writes them
// (record writes, block commits, UploadBlock). Learn (attachment-annotation-files#file-size-limits): MaxUploadFileSize
// applies to the file's Base64 encoding, so the unit is the encoded length; the limit honours /_sim overrides.
export function assertAttachmentSize(state, base64Length) {
  if (base64Length > platformValues(state).MaxUploadFileSize)
    throw new DataError('Attachment file size is too big.', 400, 'AttachmentTooLarge', { innerCode: '0x80044a02' });
}

// What the platform gives an email attachment it creates (live cov9-writes/1797673579065 writes.r9-attachment-create-with-body
// and its variants): a body without a MIME type is application/octet-stream whatever the file name (.no-mimetype, r9.pdf), a
// row without a body keeps none (writes.r9-attachment-blocks-round-trip.no-body.create); an empty body is no body, of size 0
// (.zero-bytes); the row is number 0 of its activity, carries the activity's subject and the overwrite time's minimum.
const ATTACHMENT = 'activitymimeattachment';
const NO_OVERWRITE = '1900-01-01T00:00:00Z';
const ATTACHMENT_OBJECT = /^(?:objectid|objecttypecode)$|^objectid_\w+@odata\.bind$/;
/**
 * A Web API create of an attachment that names neither its activity nor its type is refused (live cov9-writes/1797673579065
 * writes.r9-attachment-create-with-body.no-object).
 */
export function assertAttachmentObject(entity, body) {
  if (entity !== ATTACHMENT || !body || typeof body !== 'object') return;
  if (Object.keys(body).some((key) => ATTACHMENT_OBJECT.test(key) && body[key] != null)) return;
  throw new DataError(
    'The attachment cannot be saved. The ObjectTypeCode and ObjectID are missing.',
    400,
    'InvalidRequest',
    {
      innerCode: '0x80040203',
    },
  );
}
export function stampActivityAttachment(entity, row, subjectOf, newId) {
  if (entity !== ATTACHMENT) return;
  const bytes = row.body != null || row.__blobkey != null;
  if (row.body === '') row.body = null;
  if (row.body == null && row.__blobkey == null) row.filesize ??= 0;
  if (bytes) row.mimetype ??= 'application/octet-stream';
  // The file is a row of its own (attachment) that every attachment references, a body or none
  // (.read and writes.r9-attachment-blocks-round-trip.no-body.read: _attachmentid_value set).
  row.attachmentid ??= { id: newId(), logical_name: 'attachment' };
  row.attachmentnumber ??= 0;
  row.overwritetime ??= NO_OVERWRITE;
  if (row.activitysubject == null && row.objectid?.id) row.activitysubject = subjectOf(row.objectid) ?? null;
}

// What the platform gives an activity it creates (live cov9-writes/1797673579065): an end without a start starts the
// activity at its end, and a window without a duration lasts its minutes (writes.r9-task-create-regarding-contact:
// scheduledend alone answers scheduledstart = scheduledend, scheduleddurationminutes 0); an email is safe, has no
// attachments yet and keeps a plain-text description as the HTML document its safe copy is
// (writes.r9-email-draft-with-activity-parties: isunsafe 0, attachmentcount 0, safedescription).
const MINUTE = 60000;
const EMAIL = 'email';
const safeDocument = (text) =>
  `<html>\r\n<head>\r\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8">\r\n</head>\r\n<body>\r\n${text}\r\n</body>\r\n</html>\r\n`;
// Markup is sanitized by the platform, which is not reproduced: only plain text gets its safe copy.
const safeCopy = (text) => (typeof text === 'string' && !text.includes('<') ? safeDocument(text) : null);
/**
 * An activity that leaves its Open state (statecode 0) ends then: an empty actualend takes the time of the update
 * (live cov10-writes/1797692952815 writes.r10-task-closed-readback.close sets statecode 1; .closed-read answers actualend
 * at the PATCH's time, and .patch-closed.after keeps it).
 */
const activityState = (value) => Number(value?.value ?? value ?? 0);
/**
 * A calendar activity (one whose scheduled window is required: an appointment) that completes records its scheduled minutes as
 * the actual ones (live cov13-writes/1797727726543 writes.r13-appointment-create-derived-columns.patch.completed.read:
 * actualdurationminutes 180 = scheduleddurationminutes; a phone call keeps none,
 * writes.r13-phonecall-create-parties-and-defaults.patch.completed.read). Scheduled (3) is still open. Cancellation
 * stamps only actualend (cov14-writes/1797787266172 writes.r14-appointment-state-scheduled and -canceled).
 */
function stampActivityClose(row, previous, entity) {
  const calendar = requiresWindow(entity);
  const open = (state) => state === 0 || (calendar && state === 3);
  const state = activityState(row.statecode);
  if (!open(activityState(previous.statecode)) || open(state)) return;
  row.actualend ??= row.modifiedon;
  if (calendar && state === 1) row.actualdurationminutes ??= row.scheduleddurationminutes ?? null;
}
const scheduledTime = (value) => (typeof value === 'string' || value instanceof Date ? parseDateValue(value) : null);
// The minutes of an activity's scheduled window, which the platform keeps whatever the caller writes (live
// cov13-writes/1797727726543: writes.r13-appointment-create-derived-columns.patch.end answers 120 after the end moved, and
// .patch.duration keeps 90 for a written 20; writes.r13-phonecall-create-parties-and-defaults.patch.times answers 20 and
// .patch.duration keeps it for a written 5).
function windowMinutes(row, requireCalendar, moved) {
  const start = scheduledTime(row.scheduledstart);
  const end = scheduledTime(row.scheduledend);
  if (requireCalendar) assertCalendarWindow(row, start, end, moved);
  // An unrelated edit to an imported row must not turn an unreadable time into a NaN duration.
  if (!start || !end) return;
  if (requireCalendar && end.ms < start.ms) {
    if (moved === 'scheduledstart') row.scheduledend = row.scheduledstart;
    else row.scheduledstart = row.scheduledend;
    row.scheduleddurationminutes = 0;
  } else row.scheduleddurationminutes = Math.round((end.ms - start.ms) / MINUTE);
}
// A single appointment endpoint that crosses the other moves both to the supplied time. Two supplied endpoints
// must be ordered, and neither may be cleared (cov14-writes/1797787266172 writes.r14-appointment-window-*).
export function stampActivityUpdate(row, changes, previous, entity, activity) {
  if (!activity) return;
  const start = Object.hasOwn(changes, 'scheduledstart');
  const end = Object.hasOwn(changes, 'scheduledend');
  const moved = start ? 'scheduledstart' : 'scheduledend';
  windowMinutes(row, (start || end) && requiresWindow(entity), start !== end ? moved : null);
  if (entity === EMAIL && Object.hasOwn(changes, 'description') && !Object.hasOwn(changes, 'safedescription'))
    row.safedescription = safeCopy(row.description);
  stampActivityClose(row, previous, entity);
}
// A calendar activity is created with its window, and no end before its start (live cov13-writes/1797727726543
// writes.r13-appointment-create-derived-columns.no-times and .end-before-start, each with its .upsert twin; no row is
// written).
function assertCalendarWindow(row, start, end, moved) {
  if (row.scheduledstart == null || row.scheduledend == null)
    throw new DataError('An appointment must have scheduled start and scheduled end set.', 400, 'InvalidArgument', {
      innerCode: '0x80040275',
    });
  if (!start || !end)
    throw new DataError('Use valid dates for scheduledstart and scheduledend.', 400, 'InvalidArgument');
  if (!moved && end.ms < start.ms)
    throw new DataError('scheduled start must be less than or equal to scheduled end', 400, 'InvalidArgument', {
      innerCode: '0x80040203',
    });
}
/**
 * The window of an activity a create writes: an end without a start starts at the end, a start without an end ends at the
 * start (live cov13-writes/1797727726543 writes.r13-appointment-create-derived-columns.duration and
 * writes.r13-phonecall-create-parties-and-defaults.no-parties: the written minutes give way to scheduledend = scheduledstart
 * and 0 minutes), and the minutes are the window's.
 */
export function stampActivityCreate(entity, row, activity) {
  if (!activity) return;
  if (row.scheduledend != null && row.scheduledstart == null) row.scheduledstart = row.scheduledend;
  if (row.scheduledstart != null && row.scheduledend == null) row.scheduledend = row.scheduledstart;
  windowMinutes(row, requiresWindow(entity));
  if (entity !== EMAIL) return;
  row.isunsafe ??= 0;
  row.attachmentcount ??= 0;
  const copy = row.safedescription == null ? safeCopy(row.description) : null;
  if (copy != null) row.safedescription = copy;
}
