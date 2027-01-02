// The table of the recording about a request value in a FetchXML condition (upstream-fixture-site.mjs opens it as the family
// `conditions`): fifteen jots that every visitor reads. The name of each is `case X ` and a text with one character that
// HTML, XML, LIKE or an address reads in a way of its own.
const TABLE = 'ctso_upjot';
const TEXTS = [
  ...['quote"mark', 'amp&sign', 'less<than', 'digit<5', 'more>than', "apos'trophe", 'plus+sign', 'hash#sign'],
  ...['per%cent', 'under_score', 'brack[et', 'umlaut\u00e9x', 'two words', 'plainrow', 'ent&quot;ity'],
];
const id = (n) => `c5c5c5c5-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Adds the jots and their Global permission for the web roles `everyone` holds. */
export function addConditionFamily({ initial }, { everyone }) {
  initial.mappings[TABLE] = {
    logicalName: TABLE,
    entitySet: `${TABLE}s`,
    ownership: 'UserOwned',
    idColumn: `${TABLE}id`,
    nameColumn: 'ctso_name',
    fields: { ctso_name: { dataverseType: 'nvarchar', maxLength: 200 } },
    relationships: {},
  };
  initial.tables[TABLE] = TEXTS.map((text, index) => ({
    [`${TABLE}id`]: id(7201 + index),
    statecode: 0,
    ctso_name: `case X ${text}`,
  }));
  initial.permissions.push({
    id: id(7200),
    entity: TABLE,
    roles: everyone,
    operations: ['read'],
    scope: 'global',
  });
}
