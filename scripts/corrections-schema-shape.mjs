// The JSON Schema shape of a corrections file (mirage/docs/corrections.md): one alternative for each kind of target, with
// the changes it takes. The words come from the reader (mirage/lib/corrections.mjs, corrections-targets.mjs); this file
// adds what the values look like. test/corrections-schema.test.mjs compares it with the reader.
import {
  COLUMN_TYPES,
  IMAGE_TYPES,
  STEP_MODES,
  STEP_STAGES,
  VARIABLE_TYPES,
} from '../mirage/lib/corrections-targets.mjs';
import { COMPONENT_KINDS, componentIdField } from '../mirage/lib/portal-component-types.mjs';

// The tables of a portal without a component type.
const PLAIN_TABLES = ['website', 'websitelanguage', 'urlhistory', 'ad', 'poll', 'polloption'];
const PORTAL_TABLES = [...new Set([...Object.values(COMPONENT_KINDS), ...PLAIN_TABLES])];

const flag = { type: 'boolean' };
const scalar = { type: ['string', 'number', 'boolean'] };
const anything = {};
const pattern = (source) => ({ type: 'string', pattern: source });
const either = (...shapes) => ({ anyOf: shapes });
const list = (items, limits = {}) => ({ type: 'array', items, ...limits });
const described = (description, shape) => ({ description, ...shape });
const wordsOf = (table) => ({ enum: Object.keys(table) });
const ref = (name) => ({ $ref: `#/definitions/${name}` });
/** A mapping with these keys only. Null clears nothing here: no layer lies below a corrections file. */
const closed = (properties, required = []) => ({
  type: 'object',
  properties,
  additionalProperties: false,
  ...(required.length ? { required } : {}),
});

const filled = pattern(String.raw`[^\s]`);
const some = pattern(String.raw`[\s\S]`);
const text = { type: 'string' };
const wholeNumber = { type: 'integer', minimum: 0 };
const absent = { type: 'null' };
const guid = pattern(String.raw`^\{?[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\}?$`);
const hash = pattern('^[0-9a-fA-F]{64}$');
const recordName = pattern(String.raw`^[^*]*[^*\s][^*]*$`);
const members = list(recordName, { minItems: 1 });
const schemaName = String.raw`^[A-Za-z][\w.\-]*$`;
const logicalName = pattern(String.raw`^[a-z]\w*$`);
const columns = list(logicalName);

const file = described(
  'A file relative to the corrections file. When given, sha256 must match its exact bytes.',
  closed({ file: filled, sha256: hash }, ['file']),
);
const profile = described(
  'What the record has with that deployment profile.',
  closed({ profile: filled }, ['profile']),
);
const exported = described(
  'What the export has, without the profile.',
  closed({ export: { enum: [true] } }, ['export']),
);
const hashed = described('The hash of a large value.', closed({ sha256: hash }, ['sha256']));

const WANTED = 'The value that the local run has instead.';
const EXPECTED =
  'The value that the source has now; with another one the entry changes nothing. For purpose local-only, any stands for every value.';
const wanted = described(WANTED, either(scalar, file, profile, exported));
const expected = described(EXPECTED, either(scalar, absent, file, profile, exported, hashed));
const replace = described(
  'Replaces parts of a text: all of the steps, or none.',
  list(
    either(
      closed({ find: some, with: text, count: { type: 'integer', minimum: 1 } }, ['find', 'with']),
      closed({ after: filled, before: filled, with: text }, ['after', 'before', 'with']),
    ),
    { minItems: 1 },
  ),
);
const include = described('Adds names to a list, or roles to a record.', members);
const exclude = described('Takes names out of a list, or roles from a record.', members);

const BASE = {
  id: described('A name of its own, which the reports use.', pattern(String.raw`^[A-Za-z0-9][\w.\-]*$`)),
  purpose: described(
    'matches-live (as on the hosted site), fixes-defect (better than the hosted site) or local-only.',
    { enum: ['matches-live', 'fixes-defect', 'local-only'] },
  ),
  reason: described('Why the correction is needed, for a reader who does not know the portal.', filled),
  defect: described(
    'The link or number under which the owners of the portal know the defect. Required for fixes-defect.',
    either(filled, { type: 'integer' }),
  ),
  evidence: described(
    'Where and when you saw it on the hosted site. Required for matches-live.',
    either(filled, { type: 'integer' }),
  ),
  profiles: described(
    'The deployment profiles for which it applies. Without it: every one, and a start without a profile.',
    list(filled, { minItems: 1 }),
  ),
  changesAccess: described('true states that the entry changes who may read or write.', flag),
  optional: described(
    'true lets the file that the entry names be missing: the entry then changes nothing, and a warning says so. Not with changesAccess.',
    flag,
  ),
};
const entry = (description, properties, required) =>
  described(description, closed({ ...BASE, ...properties }, ['id', 'purpose', 'reason', ...required]));
const target = (word, record = recordName) => described('What the entry changes.', closed({ [word]: record }, [word]));

const anyCaseLetter = (letter) => `[${letter.toUpperCase()}${letter}]`;
const tableNames = [
  ...new Set([...PORTAL_TABLES, ...Object.values(COMPONENT_KINDS).map((kind) => componentIdField(kind).slice(0, -2))]),
];
/** A table of a portal in every spelling that the reader takes: with its prefix, by its own name, in any letter case. */
const tableWord = `^(?:adx_|mspp_)?(?:${tableNames.map((name) => name.replaceAll(/[a-z]/g, anyCaseLetter)).join('|')})$`;
const portalTarget = described('One table and one record, by name or id.', {
  ...closed({
    ...Object.fromEntries(PORTAL_TABLES.map((table) => [table, recordName])),
    language: described(
      'Code, name, LCID or id of the language, for a contentsnippet or a webpage.',
      either(filled, { type: 'integer' }),
    ),
  }),
  patternProperties: { [tableWord]: recordName },
});

const variableCreate = {
  type: wordsOf(VARIABLE_TYPES),
  value: scalar,
  label: filled,
};
const CREATE = 'Declares what no Solution has.';
const typeOfStep = either(filled, closed({ type: filled, assembly: filled }, ['type', 'assembly']));
const flowValue = [scalar, absent, closed({ json: anything }, ['json'])];
const roles = list(recordName);

const ENTRIES = {
  portalRecord: entry(
    'A record of the portal.',
    {
      target: portalTarget,
      field: described('The column, with or without its prefix.', filled),
      expect: expected,
      set: wanted,
      replace,
      include,
      exclude,
      active: described('Switches the record on or off.', flag),
      create: described('Adds a record with these fields.', {
        type: 'object',
        properties: { id: guid },
        additionalProperties: either(scalar, list(scalar), file),
      }),
    },
    ['target'],
  ),
  environmentVariable: entry(
    'An environment variable.',
    {
      target: target('environmentVariable'),
      expect: expected,
      set: wanted,
      create: described(CREATE, closed(variableCreate, ['type'])),
    },
    ['target'],
  ),
  environmentVariables: entry(
    'Several environment variables with one explanation. Each has its own status, under <id>:<variable>.',
    {
      targets: described(
        'A list of variables that all get the same change, or a map with what each of them states itself.',
        closed(
          {
            environmentVariable: either(list(pattern(schemaName), { minItems: 1 }), {
              type: 'object',
              propertyNames: { pattern: schemaName },
              additionalProperties: either(
                absent,
                closed({
                  expect: expected,
                  set: wanted,
                  create: described(CREATE, closed(variableCreate)),
                  changesAccess: flag,
                  optional: flag,
                }),
              ),
            }),
          },
          ['environmentVariable'],
        ),
      ),
      expect: expected,
      set: wanted,
      create: described(CREATE, closed(variableCreate)),
    },
    ['targets'],
  ),
  column: entry(
    'A column that the export lacks.',
    {
      target: target('column', pattern(String.raw`^[A-Za-z]\w*\.[A-Za-z]\w*$`)),
      create: described(
        CREATE,
        closed(
          {
            type: wordsOf(COLUMN_TYPES),
            label: filled,
            schemaName: filled,
            required: flag,
            maxLength: wholeNumber,
            precision: wholeNumber,
            targets: list(logicalName, { minItems: 1 }),
            relationship: pattern(schemaName),
            navigation: pattern(schemaName),
            options: list(closed({ value: { type: 'integer' }, label: filled }, ['value', 'label']), { minItems: 1 }),
            optionSet: filled,
          },
          ['type'],
        ),
      ),
    },
    ['target', 'create'],
  ),
  connectionReference: entry(
    'A connection reference.',
    {
      target: target('connectionReference'),
      expect: described(EXPECTED, either(scalar, absent, profile)),
      set: described('The id of a connection of the setting connections.', either(scalar, profile)),
      create: described(CREATE, closed({ connectorId: filled, connectionId: filled }, ['connectorId', 'connectionId'])),
    },
    ['target'],
  ),
  pluginStep: entry(
    'A plug-in step.',
    {
      target: target('pluginStep'),
      expect: described('The present type; null when the export names none that the assembly has.', {
        anyOf: [...typeOfStep.anyOf, absent],
      }),
      set: described('The plug-in type that the step calls, by its full name or id.', typeOfStep),
      create: described(
        CREATE,
        closed(
          {
            message: pattern(schemaName),
            table: logicalName,
            stage: wordsOf(STEP_STAGES),
            mode: wordsOf(STEP_MODES),
            type: typeOfStep,
            assembly: filled,
            rank: wholeNumber,
            filteringAttributes: columns,
            images: list(
              closed({ alias: filled, type: wordsOf(IMAGE_TYPES), attributes: columns, messagePropertyName: filled }, [
                'alias',
                'type',
              ]),
            ),
            configuration: text,
          },
          ['message', 'stage', 'type'],
        ),
      ),
    },
    ['target'],
  ),
  flow: entry(
    'One value inside the definition of a cloud flow.',
    {
      target: target('flow'),
      field: described(
        'JSON pointer of the value, from the root of the exported file.',
        pattern(String.raw`^(?:\/(?:[^~\/]|~[01])+)+$`),
      ),
      expect: described(EXPECTED, either(...flowValue, hashed)),
      set: described('The value that the local run has instead; null for none.', either(...flowValue)),
      replace,
    },
    ['target', 'field'],
  ),
  contact: entry('The web roles of a contact.', { target: target('contact'), include, exclude }, ['target']),
  applicationUser: entry(
    'The security roles of the local user of an application.',
    {
      target: target('applicationUser'),
      expect: described('The roles that the user has now.', roles),
      set: described('The roles that the user has instead.', roles),
      include,
      exclude,
    },
    ['target'],
  ),
};

/** The schema of a file that the setting `corrections` names. */
export const correctionsSchema = () => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'Paqvilo corrections',
  description: 'Local corrections of an exported portal and its Solutions (mirage/docs/corrections.md).',
  ...closed(
    { corrections: described('One entry for each correction.', list(either(...Object.keys(ENTRIES).map(ref)))) },
    ['corrections'],
  ),
  definitions: ENTRIES,
});
