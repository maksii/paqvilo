// The corrections of what is no portal record: a column, an environment variable, a connection reference, a plug-in step or
// a cloud flow of the Solutions, and the roles of a contact or an application user. This module says which changes each of
// them takes and refuses one that cannot be checked. What they do is in corrections-solution.mjs and corrections-roles.mjs.
import { hasInvalidSecretValue } from './secret-reference.mjs';

/** The types of a declared column, with the type names of a Solution export. */
export const COLUMN_TYPES = Object.freeze({
  string: 'nvarchar',
  memo: 'ntext',
  integer: 'int',
  bigint: 'bigint',
  decimal: 'decimal',
  double: 'float',
  money: 'money',
  boolean: 'bit',
  datetime: 'datetime',
  choice: 'picklist',
  choices: 'multiselectpicklist',
  lookup: 'lookup',
  uniqueidentifier: 'uniqueidentifier',
});
export const VARIABLE_TYPES = Object.freeze({
  string: 100000000,
  number: 100000001,
  boolean: 100000002,
  json: 100000003,
  datasource: 100000004,
  secret: 100000005,
});
export const STEP_STAGES = Object.freeze({ PreValidation: 10, PreOperation: 20, PostOperation: 40 });
export const STEP_MODES = Object.freeze({ Synchronous: 0, Asynchronous: 1 });
export const IMAGE_TYPES = Object.freeze({ PreImage: 0, PostImage: 1, Both: 2 });

const NAME = /^[A-Za-z][\w.-]*$/;
const COLUMN = /^[a-z]\w*$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isUnique = (values) => new Set(values).size === values.length;
const isColumnList = (value) => Array.isArray(value) && value.every((item) => COLUMN.test(item)) && isUnique(value);

/** One word of a fixed list, such as a type. */
function wordOf(value, words, label, refuse) {
  const known = Object.keys(words);
  return typeof value === 'string' && Object.hasOwn(words, value)
    ? value
    : refuse(`${label} must be ${known.slice(0, -1).join(', ')} or ${known.at(-1)}.`);
}

function wholeNumber(value, label, refuse) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
    refuse(`${label} must be a whole number from 0.`);
}

function optionsOf(value, refuse) {
  const valid =
    Array.isArray(value) &&
    value.length &&
    value.every(
      (item) =>
        isObject(item) &&
        Object.keys(item).every((key) => ['value', 'label'].includes(key)) &&
        Number.isSafeInteger(item.value) &&
        isText(item.label),
    ) &&
    isUnique(value.map((item) => item.value));
  return valid ? value : refuse('create.options must be a list of { value, label } with distinct whole numbers.');
}

const COLUMN_KEYS = [
  'type',
  'label',
  'schemaName',
  'required',
  'maxLength',
  'precision',
  'targets',
  'relationship',
  'navigation',
  'options',
  'optionSet',
];

function checkLookup(value, refuse) {
  const { targets, relationship, navigation } = value;
  if (value.type !== 'lookup') {
    if ([targets, relationship, navigation].some((item) => item !== undefined))
      refuse('create.targets, create.relationship and create.navigation go with the type lookup.');
    return;
  }
  if (!isColumnList(targets) || !targets.length) refuse('create.targets must list the tables that the lookup names.');
  for (const [key, name] of Object.entries({ relationship, navigation }))
    if (name !== undefined && !(isText(name) && NAME.test(name) && targets.length === 1))
      refuse(`create.${key} must be one name, for a lookup with one target.`);
}

function checkChoice(value, refuse) {
  const { options, optionSet, type } = value;
  if (!['choice', 'choices'].includes(type)) {
    if (options !== undefined || optionSet !== undefined)
      refuse('create.options and create.optionSet go with the types choice and choices.');
    return;
  }
  if ((options === undefined) === (optionSet === undefined))
    refuse('a choice needs either create.options or create.optionSet, the name of a global choice of the Solutions.');
  if (optionSet !== undefined && !isText(optionSet)) refuse('create.optionSet must be a name.');
  if (options !== undefined) optionsOf(options, refuse);
}

function columnCreate(value, target, { refuse, checkKeys }) {
  checkKeys(value, COLUMN_KEYS, 'create', refuse);
  wordOf(value.type, COLUMN_TYPES, 'create.type', refuse);
  wholeNumber(value.maxLength, 'create.maxLength', refuse);
  wholeNumber(value.precision, 'create.precision', refuse);
  if (value.maxLength !== undefined && !['string', 'memo'].includes(value.type))
    refuse('create.maxLength goes with the types string and memo.');
  if (value.precision !== undefined && !['decimal', 'double', 'money'].includes(value.type))
    refuse('create.precision goes with the types decimal, double and money.');
  if (value.label !== undefined && !isText(value.label)) refuse('create.label must be a text.');
  if (value.required !== undefined && typeof value.required !== 'boolean')
    refuse('create.required must be true or false.');
  const [, column] = target.record.toLowerCase().split('.');
  if (value.schemaName !== undefined && String(value.schemaName).toLowerCase() !== column)
    refuse('create.schemaName must be the name of the column in the case of its schema name.');
  checkLookup(value, refuse);
  checkChoice(value, refuse);
  return { ...value };
}

function variableCreate(value, target, { refuse, checkKeys, isScalar }) {
  checkKeys(value, ['type', 'value', 'label'], 'create', refuse);
  const type = wordOf(value.type, VARIABLE_TYPES, 'create.type', refuse);
  if (!NAME.test(target.record)) refuse('target.environmentVariable must be a schema name.');
  if (value.value !== undefined && !isScalar(value.value))
    refuse('create.value must be a text, a number, true or false.');
  if (value.label !== undefined && !isText(value.label)) refuse('create.label must be a text.');
  const text = value.value === undefined ? undefined : String(value.value);
  if (hasInvalidSecretValue(VARIABLE_TYPES[type], text))
    refuse('create.value of a secret variable must be a Key Vault secret reference.');
  return { ...value, ...(text === undefined ? {} : { value: text }) };
}

function connectionCreate(value, target, { refuse, checkKeys }) {
  checkKeys(value, ['connectorId', 'connectionId'], 'create', refuse);
  for (const key of ['connectorId', 'connectionId'])
    if (!isText(value[key])) refuse(`create needs ${key} for a connection reference.`);
  if (!NAME.test(target.record)) refuse('target.connectionReference must be a logical name.');
  return { ...value };
}

/** A plug-in type: its full name or id, or `{ type, assembly }` for one that its assembly has and the export does not list. */
function stepType(value, label, { refuse, checkKeys }) {
  if (isText(value)) return { type: value };
  if (!isObject(value)) return refuse(`${label} must be the full name or id of a plug-in type, or { type, assembly }.`);
  checkKeys(value, ['type', 'assembly'], label, refuse);
  if (!isText(value.type) || !isText(value.assembly)) return refuse(`${label} needs type and assembly.`);
  return { ...value };
}

function stepImages(value, { refuse, checkKeys }) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return refuse('create.images must be a list.');
  return value.map((image, index) => {
    const label = `create.images[${index}]`;
    checkKeys(image, ['alias', 'type', 'attributes', 'messagePropertyName'], label, refuse);
    if (!isText(image.alias)) refuse(`${label} needs an alias.`);
    wordOf(image.type, IMAGE_TYPES, `${label}.type`, refuse);
    if (image.attributes !== undefined && !isColumnList(image.attributes))
      refuse(`${label}.attributes must list columns.`);
    if (image.messagePropertyName !== undefined && !isText(image.messagePropertyName))
      refuse(`${label}.messagePropertyName must be a name.`);
    return { attributes: [], ...image };
  });
}

const STEP_KEYS = [
  'message',
  'table',
  'stage',
  'mode',
  'type',
  'assembly',
  'rank',
  'filteringAttributes',
  'images',
  'configuration',
];

function stepCreate(value, target, checks) {
  const { refuse, checkKeys, isRecordId } = checks;
  checkKeys(value, STEP_KEYS, 'create', refuse);
  if (isRecordId(target.record)) refuse('create needs the name of the new step in target.');
  const { message, table, mode = 'Synchronous', rank = 1, filteringAttributes = [], configuration } = value;
  if (!isText(message) || !NAME.test(message)) refuse('create.message must be the name of a message, such as Update.');
  if (table !== undefined && !COLUMN.test(table)) refuse('create.table must be the logical name of a table.');
  wordOf(value.stage, STEP_STAGES, 'create.stage', refuse);
  wordOf(mode, STEP_MODES, 'create.mode', refuse);
  if (mode === 'Asynchronous' && value.stage !== 'PostOperation')
    refuse('an asynchronous step runs in the stage PostOperation.');
  wholeNumber(rank, 'create.rank', refuse);
  if (!isColumnList(filteringAttributes)) refuse('create.filteringAttributes must list columns.');
  if (configuration !== undefined && typeof configuration !== 'string') refuse('create.configuration must be a text.');
  const { type, assembly, ...step } = value;
  const named = stepType(assembly === undefined ? type : { type, assembly }, 'create.type', checks);
  return { ...step, ...named, mode, rank, filteringAttributes, images: stepImages(value.images, checks) };
}

const statedOrAbsent = (value, label, checks) => (value === null ? null : stepType(value, label, checks));

function needsExpect(entry, { refuse }) {
  if (!Object.hasOwn(entry, 'expect')) refuse('set needs expect: the value that the source has now.');
}

function stepSet(entry, target, checks) {
  needsExpect(entry, checks);
  return {
    set: stepType(entry.set, 'set', checks),
    expect: statedOrAbsent(entry.expect, 'expect', checks),
  };
}

/** A value inside a flow definition: a scalar, `{ json }` for an object or a list, `{ sha256 }` for a long text, null for none. */
function flowValue(value, label, { refuse, isScalar }, hashed) {
  if (value === null) return { absent: true };
  if (isScalar(value)) return { json: value };
  if (isObject(value) && Object.keys(value).length === 1) {
    if (value.json !== undefined && value.json !== null) return { json: value.json };
    if (hashed && /^[0-9a-f]{64}$/i.test(value.sha256)) return { sha256: value.sha256.toLowerCase() };
  }
  return refuse(
    `${label} must be a text, a number, true, false, null for no value, or { json: … }${hashed ? ', or { sha256: … }' : ''}.`,
  );
}

function flowSet(entry, target, checks) {
  needsExpect(entry, checks);
  const set = flowValue(entry.set, 'set', checks, false);
  const expect = flowValue(entry.expect, 'expect', checks, true);
  if (set.absent && expect.absent) checks.refuse('set and expect both state that there is no value.');
  return { set, expect };
}

function connectionSet(entry, target, checks) {
  needsExpect(entry, checks);
  return {
    set: checks.valueOf(entry.set, 'set', ['profile'], checks.refuse),
    expect: checks.valueOf(entry.expect, 'expect', ['any', 'null', 'profile'], checks.refuse),
  };
}

function roleNames(value, label, { refuse }) {
  const valid = Array.isArray(value) && value.every(isText) && isUnique(value.map((item) => item.toLowerCase()));
  return valid && !value.includes('*') ? value : refuse(`${label} must be a list of distinct roles, by name or id.`);
}

function roleSet(entry, target, checks) {
  needsExpect(entry, checks);
  return {
    set: { roles: roleNames(entry.set, 'set', checks) },
    expect: { roles: roleNames(entry.expect, 'expect', checks) },
  };
}

const memberChange = (change) => (entry, target, checks) => {
  const names = roleNames(entry[change], change, checks);
  return { [change]: names.length ? names : checks.refuse(`${change} must name at least one role.`) };
};
const creates = (read) => (entry, target, checks) => ({ create: read(entry.create, target, checks) });

/** What each target takes: `stage` is what the change is applied to, `field` what it changes, `changes` how each is read. */
const TARGETS = {
  column: { stage: 'solution', changes: { create: creates(columnCreate) } },
  pluginStep: { stage: 'solution', field: 'plugintype', changes: { set: stepSet, create: creates(stepCreate) } },
  flow: {
    stage: 'solution',
    changes: {
      set: flowSet,
      replace: (entry, target, { replacements, refuse }) => ({ replace: replacements(entry.replace, refuse) }),
    },
  },
  connectionReference: {
    stage: 'variables',
    field: 'connectionid',
    changes: { set: connectionSet, create: creates(connectionCreate) },
  },
  contact: {
    stage: 'roles',
    field: 'webrole',
    changes: { include: memberChange('include'), exclude: memberChange('exclude') },
  },
  applicationUser: {
    stage: 'roles',
    field: 'securityrole',
    changes: { set: roleSet, include: memberChange('include'), exclude: memberChange('exclude') },
  },
};
const VARIABLE = 'environmentVariable';

/** The words that `target` takes beside the tables of a portal and environmentVariable. */
export const LOCAL_TARGETS = Object.freeze(Object.keys(TARGETS));
export const isLocalTarget = (table) => Object.hasOwn(TARGETS, table);
/** Whether this module reads the entry: a target of its own, or a new environment variable. */
export const isLocalChange = (table, change) => isLocalTarget(table) || (table === VARIABLE && change === 'create');

/** What an entry is applied to: the portal records, the Solutions, the values of the profile, or the roles of a run. */
export function correctionStage({ target: { table }, change }) {
  if (table === VARIABLE) return change === 'create' ? 'solution' : 'variables';
  return TARGETS[table]?.stage ?? 'portal';
}

/** A JSON pointer (RFC 6901) into the definition of a flow. */
function pointerOf(value, refuse) {
  const valid =
    typeof value === 'string' && /^(?:\/(?:[^~/]|~[01])+)+$/.test(value) && !value.split('/').includes('__proto__');
  return valid
    ? value
    : refuse(
        'field must be the JSON pointer of a value in the flow definition, such as /properties/definition/actions/….',
      );
}

/** The change of an entry with such a target: `{ change, field, …what it states }`. */
export function readLocalChange(entry, change, target, checks) {
  const { table, record } = target;
  const { refuse } = checks;
  if (table === 'column' && !/^[a-z]\w*\.[a-z]\w*$/i.test(record))
    refuse('target.column must be a table and a column, such as x_order.x_priority.');
  const known = table === VARIABLE ? { changes: { create: creates(variableCreate) } } : TARGETS[table];
  if (!Object.hasOwn(known.changes, change))
    refuse(`${table} takes ${Object.keys(known.changes).join(' or ')}, not ${change}.`);
  if (table !== 'flow' && entry.field !== undefined) refuse(`field does not go with ${table}.`);
  const field = change === 'create' ? null : known.field;
  return {
    change,
    field: table === 'flow' ? pointerOf(entry.field, refuse) : field,
    ...known.changes[change](entry, target, checks),
  };
}

// A flow reaches data as the user of a connection, and who may start it stands beside the connections.
const FLOW_ACCESS = /connection|authenti|runtimeSource|impersonat|invoker/i;
const flowTexts = ({ field, set, expect, replace = [] }) => [
  field,
  ...[set, expect].map((value) => JSON.stringify(value?.json ?? '')),
  ...replace.flatMap((step) => Object.values(step).map(String)),
];

/** Why the entry must state changesAccess, or null. */
export function localAccessChange(entry) {
  const { table } = entry.target;
  if (table === 'pluginStep') return 'changes which code runs with the rights of the platform';
  if (table === 'connectionReference')
    return 'changes the connection, and with it the user, that a flow or an app works as';
  if (['contact', 'applicationUser'].includes(table)) return 'changes who may read or write';
  // A parent of the connections holds them too.
  const isAccess =
    table === 'flow' && (/^\/properties$/.test(entry.field) || flowTexts(entry).some((text) => FLOW_ACCESS.test(text)));
  return isAccess ? 'changes the connection or the sign-in of a flow' : null;
}

/** Every text that such an entry writes, for the search for secrets. */
export function localTexts({ target, set, expect, create }) {
  if (target.table === 'flow')
    return [set, expect].map((value) => (value?.json === undefined ? '' : JSON.stringify(value.json)));
  return Object.values(create ?? {}).filter((value) => typeof value === 'string');
}
