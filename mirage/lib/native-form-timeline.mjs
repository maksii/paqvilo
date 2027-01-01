// Notes and timeline controls use the same settings and rights on render and on a service request.
import { TIMELINE_METADATA_TYPE, timelineFileRules } from './timeline-files.mjs';
import { PORTAL_COMMENT_TABLE } from './portal-timeline.mjs';
import { formMetadataRows } from './form-schema-fallback.mjs';
import {
  canonicalId,
  fieldOf,
  metadataFor,
  settingsJson,
  formText,
  requestLanguage,
} from './native-component-settings.mjs';

export const timelineMetadata = (rows) => metadataFor(rows, TIMELINE_METADATA_TYPE, () => true);

export const notesMetadata = (rows) => metadataFor(rows, 100000005, () => true);

/** The settings of a notes control. A timeline reads its own metadata only, never the Notes metadata (recorded, two runs). */
function notesControlSettings(rows, timeline) {
  return timeline
    ? settingsJson(fieldOf(timelineMetadata(rows), 'timeline_settings'))
    : settingsJson(fieldOf(notesMetadata(rows), 'notes_settings'));
}

export const notesCellSettings = (rows, cell, timeline) => ({
  ...cell.settings,
  ...notesControlSettings(rows, timeline),
});

/** Whether a notes control is the activity timeline: it lists the record's activities and adds portal comments, not notes. */
export const isTimelineCell = (cell) =>
  cell.type === 'notes' && String(cell.defaultTab ?? '').toLowerCase() === 'activitiestab';

/**
 * The rules for the files of a timeline comment from the form's metadata as it is now, or null for a timeline that offers
 * no Add. The files of a timeline that only its local cell settings describe stay unchecked.
 */
export function timelineCommentRules({ portal, kind, definition, stepId, cell, lcid }) {
  const rows = formMetadataRows(portal, kind === 'webform' ? null : definition, stepId);
  const settings = notesCellSettings(rows, cell, true);
  if (settings.CreateEnabled !== true) return null;
  const language = requestLanguage({ __language: { lcid } }, portal);
  const rules = timelineFileRules(settings, (value, fallback) => formText(value, fallback, language));
  return timelineMetadata(rows) ? rules : { ...rules, restrict: false, maximumSize: 0 };
}

/** Whether a basic form still has Timeline metadata, also when it offers no Add any more. */
export const hasTimelineMetadata = (portal, definition) =>
  Boolean(timelineMetadata(formMetadataRows(portal, definition, null)));

// The notes services, or the activity timeline's (the platform's default portal route, EntityActivity/GetActivities),
// which neither adds notes nor edits them here.
const COMMENT_RIGHTS = ['create', 'append', 'appendTo'];

/** The rights that the visitor lacks to comment on the record: Create and Append on the comment, AppendTo on the record. */
export function missingCommentRights(store, entity, id, record, identity) {
  if (typeof store?.allowed !== 'function' || !record) return COMMENT_RIGHTS;
  try {
    store.resolveMapping(PORTAL_COMMENT_TABLE);
  } catch {
    return COMMENT_RIGHTS;
  }
  const comment = { regardingobjectid: { id: canonicalId(id), logical_name: entity } };
  return COMMENT_RIGHTS.filter((right) =>
    right === 'appendTo'
      ? !store.allowed(entity, right, record, identity)
      : !store.allowed(PORTAL_COMMENT_TABLE, right, comment, identity),
  );
}
