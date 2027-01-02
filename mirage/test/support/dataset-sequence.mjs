// Runs a sequence of starts on one kept state, and compares the result with a new state of the same profile. The rule
// (mirage/docs/data-packs.md, "Changed packs and kept state"): both have the same rows, but for what a person changed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { configuredRules } from '../../lib/permission-source.mjs';
import { packStateFixture } from '../fixtures/pack-state.mjs';
import { recordId } from './hosted-site.mjs';

const table = (name, more = {}) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  ...more,
});
export const sequenceMappings = () => ({
  x_place: table('x_place', {
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_duedate: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly' },
      x_opened: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly' },
    },
  }),
  x_region: table('x_region'),
});
/** Rows by a short number: `{ 1: { x_name } }`. */
const rowsOf = (name, rows) =>
  Object.entries(rows).map(([number, columns]) => ({ [`${name}id`]: recordId(number), ...columns }));
const tablesOf = ({ places = {}, regions }) => ({
  x_place: rowsOf('x_place', places),
  ...(regions ? { x_region: rowsOf('x_region', regions) } : {}),
});
export const region = (number) => ({ id: recordId(number), logical_name: 'x_region' });

/**
 * `data` has the content of each dataset and preset by ID, `{ places, regions, base }` with `plugins`, `permissions` and
 * `personaCatalog`, and can change between two starts.
 * `mappings` are the tables of all of them. A dataset can have `own` `{ mappings, tables }` beside them, for the tables `others`. An item of a profile is `{ id, file: true, … }` for a dataset file, else a dataset of the pack.
 */
export async function datasetSequence(
  t,
  data,
  { presets = {}, mappings = sequenceMappings(), others = [], ...options } = {},
) {
  const { root, start } = await packStateFixture(t);
  let states = 0;
  const shown = (app) => shownBy(app, others);
  const body = ({ base, places, regions, own = {}, ...access }) => ({
    ...(base ? { base } : {}),
    ...access,
    mappings: { ...mappings, ...own.mappings },
    tables: { ...tablesOf({ places, regions }), ...own.tables },
  });
  const pack = () => ({
    id: 'contoso',
    name: 'Contoso',
    description: 'Invented',
    matches: () => true,
    presets: () =>
      Object.fromEntries(
        Object.entries({ base: {}, ...presets }).map(([id, { places, regions, ...access }]) => [
          id,
          {
            name: id,
            description: 'Invented',
            ...access,
            // One with only permissions has no rows.
            ...(access.permissions && !places ? {} : { mappings, tables: tablesOf({ places, regions }) }),
          },
        ]),
      ),
    datasets: Object.fromEntries(Object.keys(data).map((id) => [id, () => body(data[id])])),
  });
  const itemOf = ({ file, ...item }) => {
    if (!file) return { pack: 'contoso', ...item };
    const at = path.join(root, `${item.id}.json`);
    fs.writeFileSync(at, JSON.stringify(body(data[item.id])));
    return { ...item, file: at };
  };
  const run = (profile, more) => start(pack(), { ...options, datasets: profile.map(itemOf), ...more });
  const sequence = {
    root,
    /** Starts on the kept state, lets `work(app)` use the site, and stops. */
    async start(profile, { refresh, work, ...more } = {}) {
      const app = await run(profile, { ...(refresh ? { refreshDatasets: refresh } : {}), ...more });
      const before = sequence.kept;
      const started = shown(app);
      if (before) assertVersions(before, started);
      const result = await work?.(app);
      sequence.kept = shown(app);
      await app.close();
      return result;
    },
    /** What a start with a new state file shows. */
    async fresh(profile, more) {
      const app = await run(profile, { stateFile: path.join(root, `fresh-${states++}.json`), ...more });
      const result = shown(app);
      await app.close();
      return result;
    },
    async assertAsNew(profile, label, more) {
      const fresh = await sequence.fresh(profile, more);
      assert.deepEqual(sequence.kept.rows, fresh.rows, `${label}: rows`);
      assert.deepEqual(sequence.kept.others, fresh.others, `${label}: other tables`);
      assert.deepEqual(sequence.kept.access, fresh.access, `${label}: access`);
      assert.deepEqual(sequence.kept.claims, fresh.claims, `${label}: claims`);
    },
  };
  return sequence;
}

/** A start gives a new version to exactly the rows that it adds or changes, and each row has a version of its own. */
function assertVersions(before, after) {
  const versions = Object.values(after.versions);
  const highest = Math.max(0, ...Object.values(before.versions).filter((version) => version > 0));
  assert.ok(versions.every((version) => version > 0));
  assert.equal(new Set(versions).size, versions.length, 'no version twice');
  for (const [key, version] of Object.entries(after.versions))
    // A row that came without the Web API has its version from the next start on.
    if (before.versions[key] > 0 && isDeepStrictEqual(before.rows[key], after.rows[key]))
      assert.equal(version, before.versions[key], `${key}: kept`);
    else assert.ok(version > highest, `${key}: version ${version} is new after ${highest}`);
}

/** The rules, permissions and personas of a state. */
const accessOf = (state) => ({
  plugins: state.plugins,
  permissions: configuredRules(state),
  personaCatalog: state.personaCatalog,
});

const sorted = (entries) => Object.fromEntries(entries.toSorted(([a], [b]) => (a < b ? -1 : 1)));
/** What the records say: by dataset and row, the columns that it adds and writes, and which rows others have too. */
function claimsOf({ datasetSlices = [], datasetSliceDetails: details, datasetsOver = {} } = {}) {
  const keysOf = (texts) =>
    Object.entries(texts).flatMap(([table, text]) => JSON.parse(text).map(([key]) => `${table} ${numberOf(key)}`));
  const columnsOf = (columns) => columns && columns.toSorted();
  return {
    over: keysOf(datasetsOver).toSorted(),
    datasets: datasetSlices.map((id) => {
      const { patches, supplied, sources } = details[id].added;
      const rows = Object.entries(supplied).flatMap(([table, text]) =>
        JSON.parse(text).flatMap(([added, patched, keys]) =>
          keys.split('\n').map((key) => [`${table} ${numberOf(key)}`, [columnsOf(added), columnsOf(patched)]]),
        ),
      );
      const won = { rules: details[id].pluginIds, ...details[id].added };
      for (const name of ['patches', 'supplied', 'sources', 'mappings', 'mapped', 'access']) delete won[name];
      return { id, patches, rows: sorted(rows), shared: keysOf(sources).toSorted(), won };
    }),
  };
}
/** The mapping of a table and its rows without their versions, in the order of their text. */
function tableOf(store, name) {
  const rows = Array.from(store.tableRows(name) ?? [], (row) => {
    const values = { ...row };
    delete values.versionnumber;
    return values;
  });
  const textOf = (row) => JSON.stringify(row);
  return {
    mapping: structuredClone(store.state.mappings[name]),
    rows: rows.toSorted((a, b) => textOf(a).localeCompare(textOf(b))),
  };
}
const numberOf = (id) => Number(id.slice(-12));
function shownBy({ store }, others) {
  const rows = {};
  const versions = {};
  for (const name of ['x_place', 'x_region'])
    for (const { [`${name}id`]: id, versionnumber, ...row } of store.tableRows(name) ?? []) {
      const key = `${name} ${numberOf(id)}`;
      // A second row with the same ID is shown too.
      (rows[key] ??= []).push(row);
      versions[key] = Number(versionnumber);
    }
  return {
    rows: sorted(Object.entries(rows)),
    others: Object.fromEntries(others.map((name) => [name, tableOf(store, name)])),
    versions,
    access: accessOf(store.state),
    claims: claimsOf(store.state.provenance),
  };
}
