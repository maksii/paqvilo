// The settings in the text column orgdborgsettings of the organization row, read as XML: a commented-out element is no
// setting, and CDATA and entities keep their text.
import { DataError } from './data-error.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { organizationRecord } from './organization-context.mjs';

const localName = (node) => node.name.split(':').at(-1);
function readSettings(text) {
  try {
    const root = parseXmlDocument(text);
    if (localName(root) !== 'OrgSettings') return null;
    return {
      attrs: root.attrs,
      settings: new Map(root.children.map((node) => [localName(node).toLowerCase(), node])),
    };
  } catch (error) {
    if (error instanceof DataError) return null;
    throw error;
  }
}

let last = { text: null, read: null };
/**
 * { attrs, settings } of a settings text: the elements by their name in lower case without a prefix, the last one of a
 * name counting. null for a text that is no well-formed <OrgSettings> document. The answer is shared: do not change it.
 */
export function settingsOf(text) {
  if (!text) return null;
  if (last.text !== text) last = { text, read: readSettings(String(text)) };
  return last.read;
}

/** The text of a setting of the organization, or undefined when the row does not have it or cannot be read. */
export const organizationXmlSetting = (storeOrState, name) =>
  settingsOf(organizationRecord(storeOrState)?.orgdborgsettings)?.settings.get(name.toLowerCase())?.text.trim();

const isSetTo = (storeOrState, name, value) =>
  organizationXmlSetting(storeOrState, name)?.toLowerCase() === String(value);

/** Whether the organization row leaves the SQL (TDS) endpoint on: only EnableTDSEndpoint false switches it off (recorded). */
export const organizationAllowsTds = (storeOrState) => !isSetTo(storeOrState, 'EnableTDSEndpoint', false);

/**
 * Record ownership across business units (Learn "Ownership-based security in Microsoft Dataverse"). Only with it a user
 * holds roles of other units, and AlwaysMoveRecordToOwnerBusinessUnit false leaves the rows of a moved user in their unit
 * (Learn "Create or edit business units").
 */
export const ownsAcrossUnits = (store) => isSetTo(store, 'EnableOwnershipAcrossBusinessUnits', true);
export const keepsRecordUnits = (store) =>
  ownsAcrossUnits(store) && isSetTo(store, 'AlwaysMoveRecordToOwnerBusinessUnit', false);
