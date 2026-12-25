// Which columns of a table hold dates, how they move, and which of them a move takes without being told (record-dates.mjs).
import { dateTimeBehavior, fieldKind, isDateOnlyField, looksLikeDate } from './dataverse-values.mjs';
import { standardFields, SYSTEM_COLUMNS } from './dataverse-standard.mjs';
import { derivedColumnsOf } from './derived-columns.mjs';
import { DAY_KIND, LOCAL_KIND, WALL_KIND } from './record-date-values.mjs';

// Dates of a person's life do not get younger with the data.
const LIFE_DATE = /birth|anniversary|deceased|dateofdeath|(?:(?:^|_)dob$)/;
const CALCULATED = [1, 2, 3];

/**
 * The date columns of one table: `kindOf(name, value)` answers how a value of the column moves, or null for a column that
 * holds no dates; `byDefault(name)` whether a move takes the column without naming it; `derived(name)` whether the platform
 * calculates it. `mappings` holds definitions that the store does not have yet: those of a preset or dataset on its way in.
 */
export function dateColumns({ store, metadataFields, exclude = [], mappings = {} }, table) {
  const arriving = mappings[table];
  const definitions = {
    ...SYSTEM_COLUMNS,
    ...standardFields(table),
    ...arriving?.fieldMetadata,
    ...arriving?.fields,
    ...store.fieldDefinitions(table, metadataFields, { readOnly: true }),
  };
  const kinds = new Map();
  for (const [name, definition] of Object.entries(definitions)) {
    const kind = fieldKind(definition);
    let moves = null;
    if (kind === 'datetime') {
      moves = LOCAL_KIND;
      if (isDateOnlyField(definition)) moves = DAY_KIND;
      else if (dateTimeBehavior(definition) === 'timezoneindependent') moves = WALL_KIND;
    }
    // A definition without a type says nothing: the values do.
    if (kind || moves) kinds.set(name.toLowerCase(), moves);
  }
  const derived = new Set(store.computedColumns(table)?.keys());
  for (const type of CALCULATED)
    for (const name of Object.keys(derivedColumnsOf({ store, metadataFields }, table, type))) {
      derived.add(name);
      // The time a rollup was calculated at is the platform's note about its own work.
      derived.add(`${name}_date`);
    }
  const excluded = new Set(
    exclude.flatMap((entry) => {
      const [first, second] = entry.toLowerCase().split('.');
      if (second === undefined) return [first];
      return first === table ? [second] : [];
    }),
  );
  return {
    declared: [...kinds].filter(([, kind]) => kind).map(([name]) => name),
    has: (name) => kinds.has(name),
    kindOf(name, value) {
      const kind = kinds.get(name);
      if (kind !== undefined) return kind;
      if (!looksLikeDate(value)) return null;
      return value.trim().length === 10 ? DAY_KIND : LOCAL_KIND;
    },
    derived: (name) => derived.has(name),
    excluded: (name) => excluded.has(name),
    byDefault: (name) => !excluded.has(name) && !derived.has(name) && !LIFE_DATE.test(name),
  };
}
