// What the mapping of a table states, and what it only guesses from the name of the table. A dataset, a file of captured rows,
// a data pack, a Solution and the Dataverse table reference state the entity set and the primary key. Without them a start
// guesses `<table>id` and the plural. A statement takes the place of a guess whichever comes first, and a guess never that of
// a statement. mirage/docs/data-packs.md, "The primary key of a table".
import { DATASET_ERRORS, datasetError } from './dataset-error.mjs';
import { readRecordValues } from './record-tables.mjs';
import { guidKey } from './dataverse-values.mjs';
import { cloneStateData, copyPlainGraph } from './state-clone.mjs';

// The values of `<property>Source` that stand for a guess, the usual one first.
// A key stays as `stored-rows` when its dataset is taken back but rows are still stored by it.
const STORED_ROWS = 'stored-rows';
// The collection name of a Solution table is not its entity set: for webresource they are webresources and webresourceset.
const GUESSES = {
  idColumn: ['convention', STORED_ROWS],
  entitySet: ['pluralized', 'intersect', 'solution-collection-name', STORED_ROWS],
};
const IDENTITY = Object.keys(GUESSES);
// The source of a statement that replaced the guess of a Solution.
const DATA_PACK = 'data-pack';
const own = (value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : undefined);

/** Whether a mapping states its `entitySet` or `idColumn`: false for one that is absent or a guess. */
export function isStated(mapping, property) {
  if (mapping?.[property] == null) return false;
  if (mapping.userConfigured === true) return true;
  const source = mapping[`${property}Source`];
  if (source !== undefined) return !GUESSES[property].includes(source);
  return (mapping[`${property}Inferred`] ?? mapping.inferred) !== true;
}
const statesAny = (mapping) => IDENTITY.some((property) => isStated(mapping, property));

/** Whether only relationships of the Solutions name the table: its entity set and key are guesses. */
export const isNamedOnly = (mapping) => mapping?.metadataSources?.length === 0;
const isSolutionTable = (mapping) => Boolean(mapping?.metadataSources?.length);

/**
 * Gives a mapping that a preset or a dataset declares the relationships of a table the Solutions only name, in place of the
 * ones an earlier import gave it (`solutionRelationships`). Without `named` they go. Everything else stays as declared.
 */
export function withNamedRelationships({ solutionRelationships = [], ...mapping }, named) {
  const relationships = { ...mapping.relationships };
  for (const navigation of solutionRelationships) delete relationships[navigation];
  const added = copyPlainGraph(named?.relationships ?? {});
  return {
    ...mapping,
    relationships: { ...relationships, ...added },
    ...(named ? { solutionRelationships: Object.keys(added) } : {}),
  };
}

function forget(mapping, property) {
  for (const name of [property, `${property}Source`, `${property}Inferred`]) delete mapping[name];
}

// The marks of a mapping in which a statement replaced a guess. Without a Solution it is no import any more, which the next
// import would replace. What stays a guess (`guessed`, read before the statement came) keeps its source.
const guessesOf = (mapping, stated) =>
  IDENTITY.filter(
    (property) => !stated.includes(property) && mapping[property] != null && !isStated(mapping, property),
  );
function mark(mapping, guessed) {
  for (const property of guessed) mapping[`${property}Source`] ??= GUESSES[property][0];
  if (isSolutionTable(mapping)) {
    for (const property of IDENTITY) mapping[`${property}Inferred`] = guessed.includes(property);
    mapping.inferred = guessed.length > 0;
    return mapping;
  }
  for (const name of ['inferred', 'entitySetInferred', 'idColumnInferred']) delete mapping[name];
  if (isNamedOnly(mapping)) delete mapping.metadataSources;
  return mapping;
}

/** Takes what `from` states and `mapping` does not into `mapping`, and answers the names of these properties. */
export function takeStatements(mapping, from) {
  const taken = IDENTITY.filter((property) => !isStated(mapping, property) && isStated(from, property));
  const guessed = guessesOf(mapping, taken);
  for (const property of taken) {
    const source = from[`${property}Source`];
    forget(mapping, property);
    mapping[property] = from[property];
    if (source !== undefined) mapping[`${property}Source`] = source;
    else if (isSolutionTable(mapping)) mapping[`${property}Source`] = DATA_PACK;
  }
  if (taken.length) mark(mapping, guessed);
  return taken;
}

/** The statements of data packs in a mapping that an import replaces; those of an earlier import are not among them. */
export function packStatements(mapping) {
  const isDeclared = Boolean(mapping?.solutionRelationships);
  const stated = IDENTITY.filter(
    (property) => isStated(mapping, property) && (isDeclared || mapping[`${property}Source`] === DATA_PACK),
  );
  return Object.fromEntries(
    stated.flatMap((property) => [
      [property, mapping[property]],
      [`${property}Source`, DATA_PACK],
    ]),
  );
}

/** What a preset itself states in a mapping: a saved one also has copies of what the state had from the sources. */
export function presetStatements(mapping) {
  if (isSolutionTable(mapping)) return packStatements(mapping);
  return mapping?.inferred === true ? {} : mapping;
}

/** Whether the key of a mapping is only that of the rows that a dataset left. */
export const isStoredKey = (mapping) => mapping?.idColumnSource === STORED_ROWS;
/** `mapping` with the key `idColumn` of stored rows, which nobody states any more. */
export const storedKey = (mapping, idColumn) => {
  const kept = { ...mapping, idColumn, idColumnSource: STORED_ROWS };
  // Without these marks it is not what an import leaves of a removed table, which the next start would replace.
  if (!isSolutionTable(kept)) for (const property of IDENTITY) delete kept[`${property}Inferred`];
  return kept;
};
/** The mapping of a table that nobody describes any more, for the rows that are still in it. */
export const leftMapping = (mapping) => ({
  ...storedKey(mapping, mapping.idColumn),
  entitySetSource: STORED_ROWS,
  inferred: false,
});
export const isLeftMapping = (mapping) => mapping?.entitySetSource === STORED_ROWS;
/** The mapping of an import that leaves the key open, with the key of stored rows that `existing` has. */
export const withStoredKey = (mapping, existing) =>
  isStoredKey(existing) && !isStated(mapping, 'idColumn') ? storedKey(mapping, existing.idColumn) : mapping;

// Of two mappings that are merged, the guess goes where the other one has a value, with its marks.
function dropGuesses(mapping, other) {
  for (const property of IDENTITY)
    if (other[property] != null && !isStated(mapping, property)) forget(mapping, property);
  if (!statesAny(other)) return;
  delete mapping.inferred;
  if (isNamedOnly(mapping)) delete mapping.metadataSources;
}

const joined = (under, over) => ({
  ...under,
  ...over,
  relationships: { ...under.relationships, ...over.relationships },
});

/** `existing` with what `supplied` adds: the values of `existing` stay, but for its guesses that `supplied` states. */
export function mergedMapping(existing, supplied) {
  const kept = cloneStateData(existing);
  const given = cloneStateData(supplied);
  const isNamed = isNamedOnly(kept);
  const taken = takeStatements(kept, given);
  dropGuesses(given, kept);
  const mapping = joined(given, kept);
  if (!taken.length) return mapping;
  return isNamed ? withNamedRelationships(mapping, existing) : mapping;
}

/** Whether a mapping is a guess from the name of the table alone, so the first dataset with the table defines it. */
export const isGuess = (mapping) =>
  mapping?.inferred === true && mapping.userConfigured !== true && !isSolutionTable(mapping) && !statesAny(mapping);

const SUPPLIES = {
  idColumn: (added, table) => added?.mappings?.includes(table) || added?.keys?.includes(table),
  // A receipt has no list of entity sets, only all that its dataset supplied.
  entitySet: (added, table) =>
    added?.mapped !== undefined &&
    JSON.parse(added.mapped).some((mappings) => isStated(own(mappings, table), 'entitySet')),
};
/** The applied dataset that gave a table its mapping or its key, or with `property` its entity set, by ID. */
export const statingDataset = (state, table, property = 'idColumn') =>
  Object.entries(state.provenance?.datasetSliceDetails ?? {}).find(([, { added }]) =>
    SUPPLIES[property](added, table),
  )?.[0];

/** Who states the key, or the entity set, of the mapping that a state has, for a message. */
export function keySource(state, table, property = 'idColumn') {
  const mapping = own(state.mappings, table);
  const dataset = statingDataset(state, table, property);
  if (dataset !== undefined) return `the dataset '${dataset}'`;
  const source = mapping[`${property}Source`];
  if (source === 'dataverse-reference') return 'the Dataverse table reference';
  if (isSolutionTable(mapping) && source !== DATA_PACK) return 'the Solution metadata';
  return mapping.siteMembership ? 'the Power Pages data model' : 'the data that the state already has';
}

const CONFLICTS = {
  idColumn: { code: DATASET_ERRORS.keyConflict, label: 'primary keys', detail: 'keys' },
  entitySet: { code: DATASET_ERRORS.entitySetConflict, label: 'entity sets', detail: 'entitySets' },
};
/** The properties, of primary key and entity set, that both mappings state with different values. */
export const conflictsOf = (one, other) =>
  IDENTITY.filter(
    (property) => isStated(one, property) && isStated(other, property) && one[property] !== other[property],
  );

/** Refuses the values that two sources state for the `property` of a table; each is `{ mapping, source(property) }`. */
function refuseConflict(table, property, pair) {
  const { code, label, detail } = CONFLICTS[property];
  const values = pair.map(({ mapping }) => mapping[property]);
  const sources = pair.map(({ source }) => source(property));
  throw datasetError(
    code,
    `The table ${table} has two ${label}: ${sources[0]} states '${values[0]}', and ${sources[1]} states '${values[1]}'. Correct mappings.${table}.${property} in the one that is wrong.`,
    { table, [detail]: values, sources },
  );
}

/** Refuses two sources that state different primary keys or entity sets for a table. */
export function assertSameIdentity(table, one, other) {
  const [property] = conflictsOf(one.mapping, other.mapping);
  if (property) refuseConflict(table, property, [one, other]);
}

/**
 * Refuses rows that `source` generated by the key `idColumn` for a table whose mapping in the state has another one.
 * An edited mapping stays, so generated rows need its key too.
 */
export function assertGeneratedKey(state, table, idColumn, source) {
  const mapping = own(state.mappings, table);
  const key = mapping.idColumn ?? `${table}id`;
  if (key === idColumn) return;
  const sources = [source, mapping.userConfigured === true ? 'the configured mapping' : keySource(state, table)];
  throw datasetError(
    DATASET_ERRORS.keyConflict,
    `The table ${table} has two primary keys: ${sources[0]} uses '${idColumn}', and ${sources[1]} has '${key}'. Correct mappings.${table}.idColumn where it is wrong. If the Solutions changed since the last start, start the site once first.`,
    { table, keys: [idColumn, key], sources },
  );
}

/**
 * Refuses a stated key that stored rows do not have. Rows from before were stored by the guessed key, and no source says
 * what their value of the stated one is, so they would lose their identity.
 */
export function assertRowsHaveKey(state, table, before, after, source) {
  const guessed = before?.idColumn ?? `${table}id`;
  const stated = after?.idColumn ?? `${table}id`;
  if (guessed === stated || before?.userConfigured === true || isStated(before, 'idColumn')) return;
  refuseRowsWithout(state, table, [guessed, stated], source);
}

/** How many stored rows do not have their ID in the column `stated` too. */
export function lacksKey(state, table, [former, stated]) {
  if (former === stated) return 0;
  const keyOf = (value) => guidKey(value) ?? String(value).toLowerCase();
  let rows = 0;
  for (const row of readRecordValues(own(state.tables, table) ?? [])) {
    const value = own(row, stated);
    const earlier = own(row, former);
    if (value == null || (earlier != null && keyOf(earlier) !== keyOf(value))) rows++;
  }
  return rows;
}

export function refuseRowsWithout(state, table, [former, stated], source) {
  const rows = lacksKey(state, table, [former, stated]);
  if (!rows) return;
  const source_ = source();
  throw datasetError(
    DATASET_ERRORS.keyConflict,
    `The table ${table} already has ${rows} ${rows === 1 ? 'row' : 'rows'} stored by '${former}', and ${source_} states the primary key '${stated}', which they do not have. State mappings.${table}.idColumn also where these rows come from, and start with a new state or remove the rows.`,
    { table, keys: [former, stated], sources: ['the stored rows', source_], rows },
  );
}
