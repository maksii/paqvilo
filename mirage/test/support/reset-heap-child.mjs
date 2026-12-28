// Starts a portal on a preset of 40,000 rows, resets it and prints the answer's status: state-reset.test.mjs runs it in a
// small heap. The rows are the pack's own, as in a project whose pack generates its data when it loads.
import { createSimulator } from '../../server.mjs';

const [sourceDir, stateFile] = process.argv.slice(2);
const columns = Array.from({ length: 24 }, (_, index) => `x_col${index}`);
const text = { dataverseType: 'nvarchar', maxLength: 200 };
const mappings = {},
  tables = {};
for (let table = 0; table < 10; table++) {
  const logical = `x_item${table}`,
    id = `${logical}id`;
  mappings[logical] = {
    logicalName: logical,
    entitySet: `${logical}s`,
    idColumn: id,
    primaryName: 'x_name',
    fields: {
      [id]: { dataverseType: 'uniqueidentifier' },
      x_name: text,
      ...Object.fromEntries(columns.map((name) => [name, text])),
    },
  };
  // Parsed rows hold plain text; joined text would keep the pieces it was made of.
  tables[logical] = JSON.parse(
    JSON.stringify(
      Array.from({ length: 4000 }, (_, row) => ({
        [id]: `00000000-0000-4000-8${String(table).padStart(3, '0')}-${String(row).padStart(12, '0')}`,
        x_name: `Item ${table}-${row}`,
        ...Object.fromEntries(
          columns.map((name, column) => [name, `value ${table}-${row}-${column} `.padEnd(60, 'invented ')]),
        ),
      })),
    ),
  );
}
const pack = {
  id: 'contoso-scale',
  name: 'Contoso scale',
  description: 'Large invented dataset',
  matches: () => true,
  presets: () => ({
    'contoso-large': { name: 'Large', description: 'Large', mappings, tables },
    // Never applied: a reset that copies the presets it names makes these rows too.
    'contoso-other': {
      name: 'Other',
      description: 'As large',
      load: () => ({ mappings, tables: structuredClone(tables) }),
    },
  }),
};
const runtime = await createSimulator({
  sourceDir,
  stateFile,
  packs: [pack],
  preset: 'contoso-large',
  port: 0,
  watch: false,
  dataverse: { enabled: false },
});
const rows = runtime.store.state.tables.x_item9.length;
const response = await fetch(`${runtime.url}/_sim/api/reset`, {
  method: 'POST',
  headers: { 'x-sim-csrf': runtime.csrf },
});
process.stdout.write(JSON.stringify({ rows, status: response.status }));
await runtime.close();
