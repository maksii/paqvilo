import { organizationRecord } from './organization-context.mjs';
import { DataError } from './data-error.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { PLATFORM_SETTINGS, validatePlatformOverrides } from './platform-setting-definitions.mjs';

// The definitions and their validation live in platform-setting-definitions.mjs, which the settings contract loads alone.
export { validatePlatformOverrides };

const organizationSettingsCache = new WeakMap();
export function platformSettingEntries(state) {
  const overrides = validatePlatformOverrides(state.simulator?.platformOverrides);
  const { evidence: configuredEvidence, ...configured } = state.simulator?.platformDefaults ?? {};
  validatePlatformOverrides(configured);
  const org = organizationRecord(state) ?? {};
  let orgDbOrg;
  const orgValue = (d) => {
    if (!d.orgDbOrgSetting || !org.orgdborgsettings) return undefined;
    if (!orgDbOrg) {
      const cached = organizationSettingsCache.get(org);
      orgDbOrg = cached?.xml === org.orgdborgsettings ? cached.document : parseXmlDocument(org.orgdborgsettings);
      organizationSettingsCache.set(org, { xml: org.orgdborgsettings, document: orgDbOrg });
    }
    const matches = [];
    const visit = (node) => {
      if (node.name.split(':').at(-1) === d.key) matches.push(node.text.trim());
      for (const child of node.children ?? []) visit(child);
    };
    visit(orgDbOrg);
    if (!matches.length) return undefined;
    const value = Number(matches[0]);
    if (
      matches.length !== 1 ||
      !/^\d+$/.test(matches[0]) ||
      !Number.isSafeInteger(value) ||
      value < d.min ||
      value > d.max
    )
      throw new DataError('Invalid organization setting ' + d.key, 400, 'InvalidPlatformSetting');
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
      ...(catalogued ? { configuredEvidence, source: 'catalogue' } : {}),
    };
  });
}
export const platformValues = (state) => Object.fromEntries(platformSettingEntries(state).map((d) => [d.key, d.value]));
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
/** Refuses a file name whose extension, in any case, is in the organization's BlockedAttachments setting. */
export function assertExtensionAllowed(state, filename) {
  const extension = String(filename ?? '')
    .split(/[\\/]/)
    .pop()
    .split('.')
    .slice(1)
    .pop()
    ?.toLowerCase();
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
/**
 * An activity that leaves its Open state (statecode 0) ends then: an empty actualend takes the time of the update
 * (live cov10-writes/1797692952815 writes.r10-task-closed-readback.close sets statecode 1; .closed-read answers actualend
 * at the PATCH's time, and .patch-closed.after keeps it).
 */
const isOpenState = (value) => Number(value?.value ?? value ?? 0) === 0;
export function stampActivityClose(row, previous, activity) {
  if (!activity || row.actualend != null) return;
  if (isOpenState(previous.statecode) && !isOpenState(row.statecode)) row.actualend = row.modifiedon;
}
export function stampActivityCreate(entity, row, activity) {
  if (!activity) return;
  if (row.scheduledend != null && row.scheduledstart == null) row.scheduledstart = row.scheduledend;
  if (row.scheduledend != null && row.scheduledstart != null && row.scheduleddurationminutes == null)
    row.scheduleddurationminutes = Math.round((Date.parse(row.scheduledend) - Date.parse(row.scheduledstart)) / MINUTE);
  if (entity !== EMAIL) return;
  row.isunsafe ??= 0;
  row.attachmentcount ??= 0;
  // Markup is sanitized by the platform, which is not reproduced: only plain text gets its safe copy.
  if (row.safedescription == null && typeof row.description === 'string' && !row.description.includes('<'))
    row.safedescription = safeDocument(row.description);
}
