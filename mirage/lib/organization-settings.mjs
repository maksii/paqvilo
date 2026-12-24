// The settings in the text column orgdborgsettings of the organization row, read as XML: a commented-out element is no
// setting, and CDATA and entities keep their text.
import { DataError } from './data-error.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { organizationRecord } from './organization-context.mjs';

const localName = (node) => node.name.split(':').at(-1);
// { read } of a text, or { fault }: why it is no settings document. The reader's own texts speak of FetchXML.
function readSettings(text) {
  try {
    const root = parseXmlDocument(text);
    if (localName(root) !== 'OrgSettings') return { fault: `The root element is <${root.name}>, not <OrgSettings>` };
    const settings = new Map(root.children.map((node) => [localName(node).toLowerCase(), node]));
    return { read: { attrs: root.attrs, settings } };
  } catch (error) {
    if (error instanceof DataError) return { fault: error.message.replaceAll('FetchXML', 'XML').replace(/\.$/, '') };
    throw error;
  }
}

let last = { text: null };
function lastRead(text) {
  if (last.text !== text) last = { text, ...readSettings(String(text)) };
  return last;
}
/**
 * { attrs, settings } of a settings text: the elements by their name in lower case without a prefix, the last one of a
 * name counting. null for a text that is no well-formed <OrgSettings> document. The answer is shared: do not change it.
 */
export const settingsOf = (text) => (text ? (lastRead(text).read ?? null) : null);

/** Dataverse's refusal of a write that holds something that is no setting, or a value the setting does not take. */
export const invalidOrganizationSetting = (name) =>
  new DataError(
    `Invalid Organization Setting passed in: ${name}. Please check the datatype and pass in an appropriate value.`,
    400,
    'InvalidOrganizationSetting',
    { innerCode: '0x80048514' },
  );

// Whether a well-formed text has a comment. In a CDATA section the same characters are text.
function hasComment(text) {
  for (const [part] of text.matchAll(/<!--|<!\[CDATA\[[\s\S]*?\]\]>/g)) if (part === '<!--') return true;
  return false;
}

/**
 * The settings of a text that a request writes. A comment is refused, as Dataverse does (recorded for one between two
 * settings). A text that is no settings document is refused too, so that the mistake shows; Dataverse's own answer to it is
 * not recorded.
 */
export function writtenSettings(text) {
  const { read, fault } = lastRead(text);
  if (read) {
    if (hasComment(String(text))) throw invalidOrganizationSetting('#comment');
    return read;
  }
  throw new DataError(
    `orgdborgsettings must be a well-formed <OrgSettings> document. ${fault}. Nothing was stored. ` +
      'This is a local check: the answer of Dataverse to such a text is not recorded.',
    400,
    'LocalOrganizationSettingsInvalid',
  );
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
