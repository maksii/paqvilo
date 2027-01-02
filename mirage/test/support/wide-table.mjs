// An invented table with columns of every common kind, and the reads whose whole answers wide-table-read.test.mjs compares.
import { createSimulator } from '../../api.mjs';

const TENANT = '11111111-2222-4333-8444-555555555501';
const APPLICATION = '11111111-2222-4333-8444-555555555503';
const SECRET = 'INVENTED_WIDE_TABLE_SECRET';
const id = (number, prefix = '5') => `${prefix}0000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

const KINDS = [
  { field: { dataverseType: 'nvarchar' }, value: (row) => `Größe ${row}` },
  { field: { dataverseType: 'int' }, value: (row) => 1000 * row },
  { field: { dataverseType: 'datetime' }, value: () => '2026-01-02T03:04:05Z' },
  { field: { dataverseType: 'picklist' }, value: (row) => 1 + (row % 2) },
  {
    field: { dataverseType: 'lookup', targets: ['x_ref'] },
    value: () => ({ id: id(1, '6'), logical_name: 'x_ref', name: 'Référence' }),
  },
  { field: { dataverseType: 'bit' }, value: (row) => row % 2 === 0 },
  { field: { dataverseType: 'money' }, value: (row) => row + 0.5 },
];
const OPTIONS = [
  { value: 1, label: 'Één' },
  { value: 2, label: 'Two' },
];

/** A Dataverse API over `rows` rows with `columns` columns besides the key, the name and the lookup of the parent row. */
export async function wideTable({ columns, rows }) {
  const kinds = Array.from({ length: columns }, (_, index) => [`x_c${index}`, KINDS[index % KINDS.length]]);
  const fields = {
    x_name: { dataverseType: 'nvarchar' },
    x_parentid: { dataverseType: 'lookup', targets: ['x_wide'] },
    ...Object.fromEntries(kinds.map(([name, { field }]) => [name, field])),
  };
  const fieldMetadata = Object.fromEntries(
    kinds
      .filter(([, { field }]) => field.dataverseType === 'picklist')
      .map(([name]) => [name, { name, label: name, type: 'number', dataverseType: 'picklist', options: OPTIONS }]),
  );
  // Every third value is null and every fifth is missing.
  const row = (number) => ({
    x_wideid: id(number),
    x_name: `Row ${number}`,
    x_parentid: number > 1 ? { id: id(1), logical_name: 'x_wide', name: 'Row 1' } : null,
    createdon: '2026-01-01T00:00:00Z',
    modifiedon: '2026-01-01T00:00:00Z',
    versionnumber: 100 + number,
    ...Object.fromEntries(
      kinds
        .filter((_, index) => (index + number) % 5)
        .map(([name, { value }], index) => [name, (index + number) % 3 ? value(number) : null]),
    ),
    // The text of the first choice, a column that no OData answer has.
    x_c3name: 'Één',
  });
  const previous = process.env[SECRET];
  process.env[SECRET] = 'invented-local-secret';
  const restore = () => {
    if (previous === undefined) delete process.env[SECRET];
    else process.env[SECRET] = previous;
  };
  let app;
  try {
    app = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      watch: false,
      port: 0,
      log: () => {},
      clock: NOW,
      simulation: { level: 'dry-run' },
      initial: {
        mappings: {
          x_ref: {
            entitySet: 'x_refs',
            idColumn: 'x_refid',
            nameColumn: 'x_name',
            fields: { x_name: { dataverseType: 'nvarchar' } },
          },
          x_wide: {
            entitySet: 'x_wides',
            idColumn: 'x_wideid',
            nameColumn: 'x_name',
            fields,
            fieldMetadata,
            relationships: {
              x_parentid: { entity: 'x_wide', from: 'x_parentid', to: 'x_wideid', many: false },
              x_wide_children: { entity: 'x_wide', from: 'x_wideid', to: 'x_parentid', many: true },
            },
          },
        },
        tables: {
          x_ref: [{ x_refid: id(1, '6'), x_name: 'Référence', versionnumber: 50 }],
          x_wide: Array.from({ length: rows }, (_, index) => row(index + 1)),
        },
      },
      dataverse: {
        enabled: true,
        port: 0,
        tds: { enabled: false },
        tenantId: TENANT,
        organizationId: '11111111-2222-4333-8444-555555555502',
        uniqueName: 'contoso',
        applications: [
          {
            appId: APPLICATION,
            displayName: 'Invented client',
            secretEnvironmentVariable: SECRET,
            roles: ['System Administrator'],
          },
        ],
      },
    });
    const { origin } = app.dataverse;
    const response = await fetch(`${origin}/${TENANT}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APPLICATION,
        client_secret: process.env[SECRET],
        scope: `${origin}/.default`,
      }),
    });
    const { access_token: token } = await response.json();
    /** The status and the text of one answer, without the origin of this run and the version of the metadata. */
    const read = async ({ path, ...headers }) => {
      const answer = await fetch(`${origin}/api/data/v9.2/${path}`, {
        headers: { authorization: `Bearer ${token}`, ...headers },
      });
      const body = (await answer.text())
        .replaceAll(origin, 'http://dataverse.test')
        .replace(/("@Microsoft\.Dynamics\.CRM\.globalmetadataversion":)"\d+"/, '$1"0"');
      return { status: answer.status, body };
    };
    return {
      read,
      close: async () => {
        await app.close();
        restore();
      },
    };
  } catch (error) {
    await app?.close();
    restore();
    throw error;
  }
}

const annotations = { prefer: 'odata.include-annotations="*"' };
const full = { accept: 'application/json;odata.metadata=full' };
const expand = '$expand=x_parentid,x_wide_children($select=x_name,x_c1,x_c3)';
const nested = '$expand=x_parentid,x_wide_children($expand=x_parentid($select=x_name))';
export const WIDE_READS = {
  'every column': { path: 'x_wides' },
  'every column, annotated': { path: 'x_wides', ...annotations },
  'every column, full metadata': { path: 'x_wides', ...full, ...annotations },
  'every column, no metadata': { path: 'x_wides', accept: 'application/json;odata.metadata=none' },
  'some columns': { path: 'x_wides?$select=x_name,x_c3,_x_c4_value,x_c6', ...annotations },
  'every column with expansions': { path: `x_wides?${expand}`, ...annotations },
  'some columns with expansions, full metadata': {
    path: `x_wides?$select=x_name,x_c3&${expand}`,
    ...full,
    ...annotations,
  },
  'a page': { path: 'x_wides', prefer: 'odata.maxpagesize=2,odata.include-annotations="*"' },
  'one row': { path: `x_wides(${id(2)})`, ...annotations },
  'one row with expansions': { path: `x_wides(${id(1)})?${nested}`, ...annotations },
  FetchXML: {
    path: `x_wides?fetchXml=${encodeURIComponent('<fetch><entity name="x_wide"><all-attributes/><order attribute="x_name"/></entity></fetch>')}`,
    ...annotations,
  },
};
/** Every answer of WIDE_READS on a small table, by the name of the read. */
export async function wideAnswers() {
  const table = await wideTable({ columns: 14, rows: 3 });
  try {
    const answers = {};
    for (const [name, request] of Object.entries(WIDE_READS)) answers[name] = await table.read(request);
    return answers;
  } finally {
    await table.close();
  }
}
