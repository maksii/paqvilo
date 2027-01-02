// The rows that decide whether a message of a cloud flow runs: who its identity is, and which custom APIs exist. A start takes
// them from the Solutions, the saved state, the startup preset and the datasets of the profile. An inspection adds them to
// its own state. It runs no factory of a data pack, so it says which sources it could not read.
import { patchesRows } from './dataset-collisions.mjs';
import { openFileRows } from './dataset-layers.mjs';
import { replacesDatasets } from './dataset-slices.mjs';
import { presetBody } from './pack-rules.mjs';
import { identifyPresetRows } from './presets.mjs';
import { readRecordValues } from './record-tables.mjs';
import { datasetApplied, declaredDataset } from './startup-dataset.mjs';
import { guidKey } from './dataverse-values.mjs';

const TABLES = [
  'businessunit',
  'systemuser',
  'team',
  'role',
  'privilege',
  'roleprivileges',
  'systemuserroles',
  'teamroles',
  'teammembership',
  'customapi',
  'customapirequestparameter',
  'customapiresponseproperty',
  'plugintype',
];

/** The rows of TABLES in `tables`, as copies, by table. */
function rowsOf(tables) {
  const named = TABLES.filter((table) => tables?.[table]);
  return Object.fromEntries(named.map((table) => [table, structuredClone([...readRecordValues(tables[table])])]));
}

const declaredPreset = (saved, library, preset) =>
  presetBody(saved ?? { presets: {} }, [library], preset, { declaredOnly: true });
/** The declared rows of a preset, or null when only its factory knows them. `found` takes its body, which can map tables. */
function presetRows(saved, library, preset, found) {
  const body = declaredPreset(saved, library, preset);
  if (!body) throw new Error('it is not available');
  if (body.generator) return null;
  found(body);
  const tables = rowsOf(body.tables);
  identifyPresetRows(preset, { tables });
  return tables;
}

// As a dataset merges: a new row is added, and one that is there keeps its values unless `writes` says that the added row
// wins. `open` are the rows of dataset files that take further columns from the next dataset that has them.
function withRows(rows, table, added, { writes = false, file = false, open = new Set() } = {}) {
  const idOf = (row) => guidKey(row[`${table}id`]);
  const merged = [...rows];
  const places = new Map(rows.map((row, index) => [idOf(row), index]));
  for (const row of added) {
    const place = idOf(row) == null ? undefined : places.get(idOf(row));
    if (place === undefined) {
      merged.push(row);
      if (file && writes) open.add(idOf(row));
    } else if (writes) merged[place] = { ...merged[place], ...row };
    else if (open.delete(idOf(row))) merged[place] = { ...row, ...merged[place] };
  }
  return merged;
}

/**
 * The rows that a start takes from elsewhere than the Solutions, with those of the `solutions`, by table. `start`: `saved`, the
 * state that it restores or null, `preset` with `presetMode` and `presets()`, the preset library, the `datasets` of the startup profile,
 * and the `packs` and `portal`. Answers { tables, mappings, names, unread }: `mappings` of the tables that these sources map,
 * `names` of all the tables that they have, and `unread`, the sources that only a start can read, as text.
 */
export function startRows(solutions, { saved, preset, presetMode, presets, datasets, packs, portal }) {
  const unread = [];
  const mappings = {};
  const names = new Set();
  const found = (source) => {
    Object.assign(mappings, source?.mappings);
    for (const table of Object.keys(source?.tables ?? {})) names.add(table);
  };
  const read = (source, rows) => {
    try {
      const tables = rows();
      if (tables) return tables;
      unread.push(`${source} generates its rows`);
    } catch (error) {
      unread.push(`${source} could not be read (${error.message})`);
    }
    return {};
  };
  found(saved);
  const tables = rowsOf(saved?.tables);
  // The datasets whose rows are there.
  let applied = saved ?? {};
  if (preset && (presetMode === 'always' || !saved))
    read(`the startup preset ${preset}`, () => {
      const rows = presetRows(saved, presets(), preset, found);
      // A preset replaces each table that it has, and the datasets come after it again.
      Object.assign(tables, rows);
      const body = declaredPreset(saved, presets(), preset);
      if (body.generator || replacesDatasets(body)) applied = {};
      return rows;
    });
  const open = new Map(TABLES.map((table) => [table, openFileRows(applied, table)]));
  // A temporary dataset changes no row that is there.
  const add = (added, item, writes) => {
    for (const [table, rows] of Object.entries(added))
      tables[table] = withRows(tables[table] ?? [], table, rows, {
        writes,
        file: Boolean(item.file),
        open: item.temporary ? undefined : open.get(table),
      });
  };
  for (const item of datasets) {
    const source = `the dataset ${item.id}`;
    const fragment = read(source, () => (datasetApplied(applied, item, portal) ? {} : declaredDataset(packs, item)));
    found(fragment);
    if (fragment.base)
      add(
        read(`the preset ${fragment.base} of ${source}`, () => presetRows(saved, presets(), fragment.base, found)),
        item,
        false,
      );
    add(rowsOf(fragment.tables), item, patchesRows(item, fragment) === true);
  }
  // The rows of the Solutions stay beside them.
  for (const [table, rows] of Object.entries(rowsOf(solutions)))
    if (tables[table]) tables[table] = withRows(tables[table], table, rows);
  return { tables, mappings, names: [...names], unread };
}
