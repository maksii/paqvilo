// The option list of a choice, Yes/No, status or state column. A column definition keeps it in two places: the column
// facts (columnMetadata.optionSet, with the labels of every language, what the metadata reader serves) and the field's own
// options, statuses or states (what record logic reads).
import { standardGlobalOptionSets } from './dataverse-standard.mjs';
import { pickLabel } from './solution-xml.mjs';

export const OPTION_LIST = {
  picklist: 'options',
  multiselectpicklist: 'options',
  bit: 'options',
  status: 'statuses',
  state: 'states',
};

// Every table has a status and a status reason: Active (1) and Inactive (2) unless its definition says otherwise.
const STATE_COLUMNS = {
  statecode: {
    dataverseType: 'state',
    label: 'Status',
    schemaName: 'StateCode',
    states: [
      { value: 0, label: 'Active', defaultStatus: 1 },
      { value: 1, label: 'Inactive', defaultStatus: 2 },
    ],
  },
  statuscode: {
    dataverseType: 'status',
    label: 'Status Reason',
    schemaName: 'StatusCode',
    statuses: [
      { value: 1, label: 'Active', state: 0 },
      { value: 2, label: 'Inactive', state: 1 },
    ],
  },
};

const labelled = (option) => ({ ...option, label: option.label ?? pickLabel(option.labels) ?? String(option.value) });

/** The columns addStateColumns gives a table: they belong to their table, not to a solution of their own. */
export const isStateColumn = (mapping, name) =>
  mapping.dataverseMetadata?.createdByMetadataApi === true && Object.hasOwn(STATE_COLUMNS, name);

/**
 * Gives a table the metadata API created its status and status reason columns. An imported definition (facts by column
 * name) brings its own lists.
 */
export function addStateColumns(mapping, facts = {}) {
  mapping.fields ??= {};
  for (const [name, column] of Object.entries(STATE_COLUMNS)) {
    const key = OPTION_LIST[column.dataverseType];
    const list = facts[name]?.optionSet?.[key];
    if (mapping.fields[name] && !list?.length) continue;
    mapping.fields[name] = { ...structuredClone(column), ...(list?.length ? { [key]: list.map(labelled) } : {}) };
  }
  applyStateDefaults(mapping, mapping.fields.statecode.states);
}

/** The status reason a record gets with each state, from the options of its status column. */
export function applyStateDefaults(mapping, states = []) {
  const defaults = Object.fromEntries(
    states.filter((state) => Number.isInteger(state.defaultStatus)).map((state) => [state.value, state.defaultStatus]),
  );
  mapping.stateStatusDefaults = defaults;
  if (mapping.recordDefaults?.statuscode !== undefined && defaults[0] !== undefined)
    mapping.recordDefaults = { ...mapping.recordDefaults, statuscode: defaults[0] };
}

/** A copy of a column's option list that the option actions may change. */
export function copyOptions(field, key) {
  const list = field.columnMetadata?.optionSet?.[key] ?? field[key] ?? field.options ?? [];
  return structuredClone(list).map(labelled);
}

/**
 * The options of a column the metadata API created: its local list, or the list of the global choice it is bound to.
 * null when the definition has none.
 */
export function columnOptions(store, field) {
  const set = field.columnMetadata?.optionSet;
  const globalName = field.globalOptionSet ?? (set?.isGlobal ? set.name : null);
  if (!globalName) return set?.options ?? null;
  const wanted = String(globalName).toLowerCase();
  const named = (sets) => Object.values(sets ?? {}).find((item) => String(item.name).toLowerCase() === wanted);
  return (
    (named(store.state?.dataverse?.globalOptionSets) ?? named(standardGlobalOptionSets()))?.options ??
    store.platformOptions?.(globalName) ??
    null
  );
}

/** The global choices changed here although a Solution source or the standard catalogue declares them. */
export const editedChoices = (state) =>
  Object.values(state?.dataverse?.globalOptionSets ?? {}).filter((set) => set?.edited === true);

/**
 * The column definition with the option list the option actions left on it. A Solution or standard column keeps its own
 * definition; only its list is replaced: its own one (mapping.editedOptions, which applyCustomColumns restores after a source
 * reload), or the one of the global choice it is bound to (choices: editedChoices, or a function that returns them).
 */
export function withEditedOptions(mapping, name, field, choices = []) {
  if (!field) return field;
  let edit = Object.hasOwn(mapping?.editedOptions ?? {}, name) ? mapping.editedOptions[name] : null;
  if (field.optionSetType === 'global') {
    const wanted = String(field.optionSetName).toLowerCase();
    const choice = (typeof choices === 'function' ? choices() : choices).find(
      (set) => set.name.toLowerCase() === wanted,
    );
    if (choice) edit = { options: choice.options };
  }
  if (!edit) return field;
  const facts = field.columnMetadata;
  return {
    ...field,
    ...edit,
    options: Object.values(edit)[0],
    ...(facts ? { columnMetadata: { ...facts, optionSet: { ...facts.optionSet, ...edit } } } : {}),
  };
}
