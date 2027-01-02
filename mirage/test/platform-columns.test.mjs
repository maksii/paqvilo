// @test-kind contract: a rule or a preset row that fills an autonumber, calculated, rollup or formula column is reported (mirage/docs/data-packs.md); the Solution and the pack are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator, importSolutionData } from '../api.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { fieldIndexFromMappings, formatViolations, schemaFieldIndex, schemaViolations } from '../fixtures.mjs';
import { ruleFindings } from '../lib/platform-columns.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const attribute = (name, type, more = '') =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName>${more}</attribute>`;
const SOLUTION = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedOrders</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'Entities/x_order/Entity.xml': `<Entity><Name>x_order</Name><EntityInfo><entity Name="x_order"><EntitySetName>x_orders</EntitySetName><attributes>${[
    attribute('x_orderid', 'primarykey'),
    attribute('x_name', 'nvarchar'),
    attribute('x_number', 'nvarchar', '<AutoNumberFormat>O-{SEQNUM:5}</AutoNumberFormat>'),
    attribute('x_double', 'int', '<SourceType>1</SourceType>'),
    attribute('x_total', 'int', '<SourceType>2</SourceType>'),
    attribute('x_label', 'nvarchar', '<SourceType>3</SourceType>'),
    attribute('x_plain', 'int', '<SourceType>0</SourceType>'),
  ].join('')}</attributes></entity></EntityInfo></Entity>`,
};
const RULES = [
  {
    id: 'number',
    entity: 'x_order',
    operations: ['create'],
    set: { x_number: { op: 'sequence', args: ['orders', 'O-', 5] }, x_plain: 1, x_total: null },
  },
  {
    id: 'totals',
    entity: 'x_note',
    defaults: { x_number: 'another table' },
    secondary: [
      { entity: 'x_order', operation: 'update', match: { x_orderid: '$record.x_orderid' }, set: { x_total: 5 } },
      { entity: 'x_order', operation: 'delete', match: { x_orderid: '$record.x_orderid' } },
    ],
  },
];
const EXPECTED = [
  ['number', 'set.x_number', 'x_order', 'x_number', 'autonumber', 'warning'],
  ['totals', 'secondary[0].set.x_total', 'x_order', 'x_total', 'rollup', 'warning'],
];
const filled = (findings) =>
  findings
    .filter((finding) => finding.code === 'RULE_FILLS_PLATFORM_COLUMN')
    .map(({ rule, path: place, table, column, kind, severity }) => [rule, place, table, column, kind, severity]);

async function workspace(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'platform-columns-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(SOLUTION)) {
    const file = path.join(root, 'solution', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  return root;
}

test('rows of a preset that fill such a column are reported when asked', async (t) => {
  const root = await workspace(t);
  const { schema, mappings } = await importSolutionData([path.join(root, 'solution')]);
  const row = {
    x_orderid: 'one',
    x_name: 'One',
    x_number: 'O-00001',
    x_double: 2,
    x_total: 3,
    x_label: 'A',
    x_plain: 4,
  };
  const tables = { x_order: [row, { ...row, x_orderid: 'two', x_total: null }] };
  const index = schemaFieldIndex(schema, ['x_order']);
  assert.deepEqual(schemaViolations(tables, index), []);
  const found = schemaViolations(tables, index, { platformValues: true });
  assert.deepEqual(
    found.map(({ column, kind, expected, rows }) => [column, kind, expected, rows]),
    [
      ['x_double', 'platform-value', 'calculated', 2],
      ['x_label', 'platform-value', 'formula', 2],
      ['x_number', 'platform-value', 'autonumber', 2],
      ['x_total', 'platform-value', 'rollup', 1],
    ],
  );
  assert.equal(
    formatViolations(found)[2],
    'x_order.x_number: value "O-00001" fills a column that the platform gives a value (autonumber) (2 rows, e.g. one)',
  );
  const declared = { x_order: { ...mappings.x_order, fields: { x_code: { autoNumberFormat: 'C-{SEQNUM:3}' } } } };
  const own = schemaViolations({ x_order: [{ x_orderid: 'one', x_code: 'C-1' }] }, fieldIndexFromMappings(declared), {
    platformValues: true,
  });
  assert.deepEqual(
    own.map(({ column, kind }) => [column, kind]),
    [['x_code', 'platform-value']],
  );
});

test('a rule that fills such a column is a warning, whatever part of the rule does it', async (t) => {
  const root = await workspace(t);
  const { schema } = await importSolutionData([path.join(root, 'solution')]);
  assert.deepEqual(filled(ruleFindings(RULES, { schema })), EXPECTED);
  assert.deepEqual(filled(ruleFindings(RULES)), []);
});

test('inspect, preflight and a running host name the rule and its pack', async (t) => {
  const root = await workspace(t);
  await fs.writeFile(
    path.join(root, 'pack.mjs'),
    `export default { id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true,
  presets: () => ({ base: { name: 'Base', description: 'Rules', tables: { x_order: [] }, plugins: ${JSON.stringify(RULES)} } }) };`,
  );
  const settings = { runtime: { kind: 'dataverse-api' }, solutionRoots: ['solution'], dataPacks: ['./pack.mjs'] };
  const config = path.join(root, 'paqvilo.config.yml');
  await fs.writeFile(config, JSON.stringify({ sites: { orders: { mirage: settings } } }));
  const report = async (command) => {
    let text = '';
    const write = (part) => (text += part);
    const args = [command, '--config', config, '--site', 'orders', '--runtime', 'dataverse-api', '--preset', 'base'];
    const code = await runMirageCommand([...args, ...(command === 'preflight' ? ['--json'] : [])], {
      cwd: root,
      stdout: { write },
      stderr: { write },
    });
    assert.equal(code, 0, text);
    return JSON.parse(text).diagnostics;
  };
  for (const command of ['inspect', 'preflight']) {
    const diagnostics = await report(command);
    assert.deepEqual(filled(diagnostics), EXPECTED, command);
    assert.match(
      diagnostics.find((finding) => finding.rule === 'number').message,
      /^Rule number of data pack contoso fills x_order\.x_number \(set\.x_number\), which the Solution defines as an autonumber column: the platform numbers it on create\./,
    );
  }
  const app = await createSimulator({
    runtime: settings.runtime,
    solutionRoots: [path.join(root, 'solution')],
    packs: [path.join(root, 'pack.mjs')],
    projectRoot: root,
    simulation: { level: 'dry-run' },
    preset: 'base',
    port: 0,
  });
  ownedFixture(t).add(() => app.close());
  const get = async (route) =>
    (await fetch(app.url + '/_sim/api' + route, { headers: { 'x-sim-csrf': app.csrf } })).json();
  const diagnostics = await get('/diagnostics');
  assert.deepEqual(filled(diagnostics.items ?? diagnostics.diagnostics ?? diagnostics), EXPECTED);
  const packs = await get('/packs');
  assert.deepEqual(
    filled((packs.items ?? packs.packs ?? packs).find((pack) => pack.id === 'contoso').diagnostics),
    EXPECTED,
  );
});
