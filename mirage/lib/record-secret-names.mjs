// Under which name a field of a portal record is judged to be a secret or not.

// The name of such a record is a label for people or a place on the site. A setting, a variable and a snippet are looked up
// by their name to get one value, so what they are called says what that value is.
const LABELLED = new Set([
  'webpage',
  'webfile',
  'webtemplate',
  'pagetemplate',
  'webrole',
  'tablepermission',
  'webpageaccesscontrolrule',
  'websiteaccess',
  'sitemarker',
  'weblink',
  'weblinkset',
  'redirect',
  'shortcut',
  'basicform',
  'advancedform',
  'list',
]);
// A text without any markup or space can be a value that somebody keeps in a page or a template.
const TEXTS = new Set(['copy', 'source', 'customcss', 'customjavascript', 'summary']);
const isLoneValue = (field, value) => TEXTS.has(field) && !/[\s<>{}]/.test(String(value).trim());

/**
 * The name for looksSecret (companion-redaction.mjs) of a field with this value: with the name of the record, or the field
 * alone where the record only has a label, such as a page called "Reset password".
 */
export const secretNameOf = (kind, name, field, value) =>
  LABELLED.has(kind) && !isLoneValue(field, value) ? field : `${name}/${field}`;
