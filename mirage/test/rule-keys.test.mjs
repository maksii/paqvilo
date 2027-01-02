// @test-kind contract: a key of a declarative rule that nothing reads is reported with the key it was probably meant to be (mirage/docs/data-packs.md); packs and rules are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runMirageCommand } from '../cli-command.mjs';
import { createSimulator } from '../api.mjs';
import { RULE_OPERATORS, unknownRuleKeys } from '../lib/rule-keys.mjs';
import { validatePlugin } from '../lib/data.mjs';
import { contoso, packStateFixture, rule } from './fixtures/pack-state.mjs';

const named = '$record.fullname';
const file = { entity: 'x_report', operation: 'uploadFile', match: { x_reportid: '$record.x_reportid' } };
// Every key the runtime reads, at every level.
const complete = {
  id: 'complete',
  name: 'Complete',
  description: 'Every key',
  entity: 'x_report',
  enabled: true,
  operations: ['create'],
  when: "x_name ne 'skip'",
  pluginSteps: ['11111111-1111-4111-8111-111111111111'],
  values: { label: { op: 'upper', args: [named] } },
  defaults: { x_code: { op: 'sequence', args: ['reports', 'R-', 6] } },
  set: {
    x_label: '$values.label',
    x_name: { literal: { op: 'kept', anything: true } },
    x_owner: { op: 'find', args: ['contact', 'fullname'], match: { contactid: { op: 'lower', args: [named] } } },
    x_owners: { op: 'join', args: [{ op: 'findMany', args: ['contact'], match: { fullname: named } }, ', '] },
  },
  validate: [
    {
      field: 'x_name',
      required: true,
      pattern: '^.+$',
      min: 1,
      max: 9,
      oneOf: ['1'],
      assert: "x_name ne ''",
      unique: true,
      message: 'Refused',
      innerCode: '0x80040265',
    },
  ],
  secondary: [
    {
      entity: 'x_log',
      operation: 'create',
      match: { x_name: named },
      set: { x_name: '$item' },
      foreach: '$record.x_list',
    },
    { entity: 'x_log', operation: 'update', match: { x_name: named }, requireMatch: true, set: { x_name: 'done' } },
    { ...file, column: 'x_document', fileName: 'a.txt', content: named, contentType: 'text/plain' },
    { ...file, column: 'x_document', fileName: 'a.txt', contentBase64: { literal: 'YQ==' } },
    { ...file, operation: 'deleteFile', column: 'x_document' },
  ],
};

test('a rule with every key the runtime reads reports nothing', () => {
  const delayed = { id: 'later', entity: 'x_report', after: { delayMs: 10 }, set: { x_name: 'later' } };
  for (const item of [complete, delayed]) validatePlugin(item);
  assert.deepEqual(unknownRuleKeys([complete, delayed]), []);
  for (const op of RULE_OPERATORS) assert.deepEqual(unknownRuleKeys([{ set: { x_name: { op, args: [] } } }]), []);
});

test('an unknown key is reported at every level, with its place and the nearest key', () => {
  const found = unknownRuleKeys(
    [
      {
        id: 'typo',
        entity: 'x_report',
        operation: 'create',
        whenn: '',
        after: { delayMS: 1, delay: 2 },
        defaults: { x_code: { op: 'upper', arg: [named] } },
        set: { x_name: { op: 'concat', args: [{ literal: 'a', litteral: 'b' }] } },
        validate: [{ feild: 'x_name', required: true }],
        secondary: [
          { entity: 'x_log', operation: 'update', mach: {}, match: { x_name: { op: 'find', matches: {} } } },
          { ...file, column: 'x_document', filename: 'a.txt', set: { x_name: 'ignored' } },
        ],
      },
    ],
    () => 'contoso',
  );
  assert.deepEqual(
    found.map(({ path: place, nearest }) => [place, nearest]),
    [
      ['operation', 'operations'],
      ['whenn', 'when'],
      ['after.delayMS', 'delayMs'],
      ['after.delay', 'delayMs'],
      ['validate[0].feild', 'field'],
      ['defaults.x_code.arg', 'args'],
      ['set.x_name.args[0].litteral', 'literal'],
      ['secondary[0].mach', 'match'],
      ['secondary[0].match.x_name.matches', 'match'],
      ['secondary[1].filename', 'fileName'],
      ['secondary[1].set', null],
    ],
  );
  assert.ok(found.every((item) => item.code === 'RULE_KEY_UNKNOWN' && item.severity === 'warning'));
  assert.equal(
    found[0].message,
    'Rule typo of data pack contoso has the key operation, which nothing reads; it is ignored. Did you mean operations?',
  );
});

test('the expression of a pack operator may have keys of its own', () => {
  const own = { set: { x_name: { op: 'contosoStamp', format: 'short', args: [{ op: 'now', formt: 'x' }] } } };
  assert.deepEqual(
    unknownRuleKeys([own]).map((item) => item.path),
    ['set.x_name.args[0].formt'],
  );
});

const typo = { ...rule('typo', 'by rule'), operation: 'create', whenn: {} };
const unknown = (items) => items.filter((item) => item.code === 'RULE_KEY_UNKNOWN');
const described = (items) => unknown(items).map(({ pack, rule: id, key }) => [pack, id, key]);
const EXPECTED = [
  ['contoso', 'typo', 'operation'],
  ['contoso', 'typo', 'whenn'],
];

test('a portal runtime reports the keys in its diagnostics, its preflight and its packs until the rule is right', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(contoso({ rules: [typo, rule('right', 'value')] }));
  const diagnostics = async () => (await app.call('/diagnostics')).value.diagnostics;
  assert.deepEqual(described(await diagnostics()), EXPECTED);
  assert.deepEqual(described((await app.call('/preflight')).value.diagnostics), EXPECTED);
  assert.deepEqual(described((await app.call('/packs')).value.packs[0].diagnostics), EXPECTED);
  assert.equal(app.state().status.startupPreset.drift, undefined, 'the state follows the pack');
  assert.equal((await app.call('/plugins/typo', 'DELETE')).status, 200);
  assert.deepEqual(unknown(await diagnostics()), []);
  // A rule added in the administration has no pack.
  assert.equal((await app.call('/plugins', 'POST', { ...rule('own', 'x'), enable: false })).status, 201);
  assert.deepEqual(described(await diagnostics()), [[null, 'own', 'enable']]);
});

test('a standalone runtime reports the keys of a preset and of a kept state', async (t) => {
  const { root } = await packStateFixture(t);
  const start = async () => {
    const app = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      packs: [contoso({ rules: [typo] })],
      preset: 'base',
      presetMode: 'bootstrap',
      stateFile: path.join(root, 'standalone.json'),
      dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } },
      port: 0,
      watch: false,
    });
    t.after(() => app.close());
    const response = await fetch(`${app.adminOrigin ?? app.url}/_sim/api/diagnostics`);
    const { diagnostics } = await response.json();
    await app.close();
    return described(diagnostics);
  };
  assert.deepEqual(await start(), EXPECTED);
  assert.deepEqual(await start(), EXPECTED);
});

test('preflight reports the keys before the first start and from the saved state', async (t) => {
  const { root, start, stateFile } = await packStateFixture(t);
  await fs.writeFile(
    path.join(root, 'pack.mjs'),
    `export default { id: 'contoso', name: 'Contoso', description: 'Invented', matches: () => true,
  presets: () => ({ base: { name: 'Base', description: 'Rules', tables: { contact: [] },
    mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
    plugins: [${JSON.stringify(typo)}] } }) };`,
  );
  const config = path.join(root, 'paqvilo.yml');
  await fs.writeFile(
    config,
    "sites:\n  contoso:\n    source: portal\n    defaultEnv: local\n    environments: { local: 'http://127.0.0.1:8787' }\n    mirage:\n      dataPacks: [./pack.mjs]\n",
  );
  const preflight = async (...args) => {
    let text = '';
    const write = (part) => (text += part);
    const code = await runMirageCommand(
      ['preflight', '--config', config, '--site', 'contoso', '--state', stateFile, '--preset', 'base', ...args],
      { cwd: root, stdout: { write }, stderr: { write } },
    );
    assert.equal(code, 0, text);
    return text;
  };
  assert.match(await preflight(), /warning RULE_KEY_UNKNOWN - Rule typo of data pack contoso has the key operation,/);
  const { default: pack } = await import(pathToFileURL(path.join(root, 'pack.mjs')));
  await (await start(pack)).close();
  for (const mode of ['always', 'bootstrap'])
    assert.deepEqual(described(JSON.parse(await preflight('--preset-mode', mode, '--json')).diagnostics), EXPECTED);
});
