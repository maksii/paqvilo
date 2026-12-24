// The metadata of an activity timeline (form metadata type Timeline): the keys that a live site reads and the rules for the
// files of a comment, recorded 2026-12-24 on a basic form and a multistep form step, two runs. A module without imports,
// so the source checks (platform-changes.mjs) read it without the timeline service.

const lower = (value) => String(value ?? '').toLowerCase();

/** The type of the form metadata of a timeline (adx_type), whose settings are in timeline_settings. */
export const TIMELINE_METADATA_TYPE = 756150000;
// The live site's own messages for a refused file of a comment (recorded 2026-12-24, two runs), and its generic failure.
const FILE_TYPE_MESSAGE = 'The uploaded file does not match the required MIME type(s).';
const FILE_SIZE_MESSAGE = 'The uploaded file size exceeds the maximum allowed size.';
export const TIMELINE_FAILURE_MESSAGE =
  "We're sorry, but something went wrong. Please try again, and if this persists, contact the website administrator.";
// Names that follow the labels of the documentation, with the key that a live site reads in their place.
const TIMELINE_KEYS_WITHOUT_EFFECT = {
  CreateDialogOptions: 'CreateDialog',
  FileAttachmentLocation: 'AttachFileLocation',
  AcceptMimeTypes: 'AttachFileAccept',
  AcceptExtensionTypes: 'AttachFileAcceptExtensions',
  RestrictMimeTypes: 'AttachFileRestrictAccept',
  MaximumFileSize: 'AttachFileMaximumSize',
};

/**
 * The file rules of a timeline's metadata, which the page sends back with a comment. Without AttachFileRestrictAccept the
 * types are restricted, so settings that name no accepted type refuse every file (recorded 2026-12-24, two runs).
 * `text(value, fallback)` reads a localized message.
 */
export function timelineFileRules(settings, text) {
  return {
    t: 'timeline-files',
    restrict: settings.AttachFileRestrictAccept !== false,
    accept: String(settings.AttachFileAccept ?? ''),
    extensions: String(settings.AttachFileAcceptExtensions ?? ''),
    maximumSize: Number(settings.AttachFileMaximumSize) || 0,
    typeMessage: text(settings.AttachFileRestrictErrorMessage, FILE_TYPE_MESSAGE),
    sizeMessage: text(settings.AttachFileMaximumSizeErrorMessage, FILE_SIZE_MESSAGE),
  };
}

const entries = (list) =>
  list
    .toLowerCase()
    .split(',')
    .flatMap((entry) => entry.trim() || []);
const acceptsType = (pattern, type) =>
  pattern === '*' ||
  pattern === '*/*' ||
  (pattern.endsWith('/*') ? type.startsWith(pattern.slice(0, -1)) : type === pattern);

/** Whether a comment's file passes the type rule: its stated type or its extension is accepted. */
export function timelineFileAccepted(rules, { name, type }) {
  if (!rules.restrict) return true;
  const dot = lower(name).lastIndexOf('.');
  const extension = dot < 0 ? null : lower(name).slice(dot);
  return (
    entries(rules.accept).some((pattern) => acceptsType(pattern, lower(type))) ||
    entries(rules.extensions).includes(extension)
  );
}

/** Whether a comment's file of `size` bytes is within the size limit, which is in KB and inclusive. */
export const timelineFileFits = (rules, size) => !rules.maximumSize || size <= rules.maximumSize * 1024;

/** The keys of timeline settings that have no effect: { keys: [[key, the key to use]], refusesFiles }. */
export function timelineKeysWithoutEffect(settings) {
  const keys = Object.entries(TIMELINE_KEYS_WITHOUT_EFFECT).filter(([key]) => Object.hasOwn(settings, key));
  const rules = timelineFileRules(settings, (value, fallback) => fallback);
  const refusesFiles = rules.restrict && !entries(rules.accept).length && !entries(rules.extensions).length;
  return { keys, refusesFiles };
}
