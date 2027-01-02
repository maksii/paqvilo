// @test-kind contract: the JSON Schema of a corrections file accepts what the reader accepts and names a wrong key (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parse } from 'yaml';
import { schemaErrors } from './helpers/json-schema.mjs';
import { installedSchemaComment } from '../lense/config-schema-comment.mjs';
import { readCorrections } from '../mirage/lib/corrections.mjs';
import { hostedDraft } from '../mirage/lib/hosted-draft.mjs';
import { resolveDeploymentProfiles } from '../mirage/lib/deployment-profiles.mjs';
import { resolveCorrections } from '../mirage/lib/corrections-settings.mjs';
import { correctionsSite } from '../mirage/test/support/corrections-site.mjs';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const schema = JSON.parse(read('schemas/corrections.schema.json'));
const errors = (...corrections) => schemaErrors(schema, schema, { corrections });
const base = { id: 'one', purpose: 'local-only', reason: 'Invented.' };

test('every entry that the guide shows validates', () => {
  const samples = [...read('mirage/docs/corrections.md').matchAll(/^```yaml\n(.*?)^```/gms)]
    .map(([, text]) => parse(text))
    .filter((document) => Array.isArray(document.corrections));
  assert.ok(samples.length >= 6);
  for (const { corrections } of samples) for (const item of corrections) assert.deepEqual(errors(item), [], item.id);
});

// Every word of the reader is tried as a key, so that one which is added there and not to the schema is found.
const WORDS = [
  ...new Set(
    ['corrections', 'corrections-targets', 'portal-component-types'].flatMap((name) =>
      [...read(`mirage/lib/${name}.mjs`).matchAll(/'([A-Za-z]\w*)'|\b([A-Za-z]\w*)(?=\s*[:,}])/g)].map(
        ([, text, key]) => text ?? key,
      ),
    ),
  ),
];
const PLACES = {
  'an entry': { shape: 'portalRecord', of: ({ properties }) => properties, put: (key) => ({ [key]: 'x' }) },
  'a target': {
    shape: 'portalRecord',
    of: ({ properties }) => properties.target.properties,
    put: (key) => ({ target: { [key]: 'x' }, expect: 'a', set: 'b' }),
  },
  'a column': {
    shape: 'column',
    of: ({ properties }) => properties.create.properties,
    put: (key) => ({ target: { column: 'x_order.x_note' }, create: { type: 'memo', [key]: 'x' } }),
  },
  'a plug-in step': {
    shape: 'pluginStep',
    of: ({ properties }) => properties.create.properties,
    put: (key) => ({
      changesAccess: true,
      target: { pluginStep: 'Step' },
      create: { message: 'Update', stage: 'PostOperation', type: 'A', [key]: 'x' },
    }),
  },
};
const targets = Object.values(schema.definitions).flatMap(({ properties }) =>
  Object.keys(properties.target?.properties ?? {}),
);

const spelled = new RegExp(Object.keys(schema.definitions.portalRecord.properties.target.patternProperties)[0], 'u');

test('the schema knows the keys and tables of the reader, and no other', async (t) => {
  const site = await correctionsSite(t);
  const refusal = async (item) => {
    await site.writeCorrections([item]);
    return readCorrections(resolveCorrections('corrections/site.yml', site.root)).then(
      () => '',
      ({ message }) => message,
    );
  };
  for (const [name, { shape, of, put }] of Object.entries(PLACES)) {
    const keys = Object.keys(of(schema.definitions[shape]));
    const beside = { 'a target': targets, 'an entry': ['targets'] }[name] ?? [];
    const known = [...keys, ...beside];
    const wrong = [];
    for (const word of new Set([...WORDS, ...keys])) {
      const message = await refusal({ ...base, ...put(word) });
      const isKnown = !/unknown (?:key|table)/.test(message);
      if (isKnown !== (known.includes(word) || (name === 'a target' && spelled.test(word))))
        wrong.push([word, message]);
    }
    assert.deepEqual(wrong, [], name);
  }
});

test('schema and reader agree about entries, and about what they refuse', async (t) => {
  const site = await correctionsSite(t);
  const mode = { ...base, target: { sitesetting: 'Orders/Mode' } };
  const variable = { ...base, target: { environmentVariable: 'x_A' } };
  const several = (environmentVariable, given) => ({ ...base, targets: { environmentVariable }, ...given });
  const accepted = [
    { ...mode, expect: 'any', set: 'x' },
    { ...mode, optional: true, expect: 'any', set: { file: 'a.txt', sha256: 'a'.repeat(64) } },
    { ...mode, target: { adx_sitesetting: 'Orders/Mode' }, expect: 'a', set: 5 },
    { ...mode, expect: { sha256: 'a'.repeat(64) }, set: 'x' },
    { ...mode, replace: [{ find: 'a', with: 'b', count: 2 }] },
    { ...variable, expect: null, set: 'x' },
    { ...variable, create: { type: 'string' } },
    several(['x_A', 'x_B'], { expect: 'any', set: 'x' }),
    several({ x_A: { set: '1' }, x_B: null }, { expect: 'any', set: '2' }),
    { ...base, target: { column: 'x_order.x_note' }, create: { type: 'memo' } },
    { ...base, target: { webfile: 'a.css' }, optional: true, expect: 'any', set: { file: './none.css' } },
  ];
  const refused = [
    { ...mode, expect: 'any', set: 'x', note: 'y' },
    { ...mode, purpose: 'other', expect: 'any', set: 'x' },
    { ...mode, target: { unknowntable: 'x' }, expect: 'any', set: 'x' },
    { ...mode, id: 'a b', expect: 'any', set: 'x' },
    { ...mode, replace: [] },
    { ...mode, replace: [{ find: 'a' }] },
    { ...mode, active: 'yes' },
    { ...mode, profiles: [] },
    { ...mode, optional: true, expect: 'any', set: { file: 'a.txt', sha256: 'bad' } },
    { ...mode, optional: 'yes', expect: 'any', set: { file: 'a.txt' } },
    { ...variable, create: { type: 'text' } },
    several([], { expect: 'any', set: 'x' }),
    several({ x_A: { reason: 'own' } }, { expect: 'any', set: 'x' }),
    { ...base, target: { column: 'x_note' }, create: { type: 'memo' } },
    { ...base, target: { column: 'x_order.x_note' }, create: { type: 'text' } },
    { ...base, target: { flow: 'Notify' }, field: 'to', expect: 'a', set: 'b' },
  ];
  const readable = async (item) => {
    await site.writeCorrections([item]);
    return readCorrections(resolveCorrections('corrections/site.yml', site.root)).then(
      () => true,
      (error) => {
        assert.equal(error.code, 'InvalidCorrections', error.stack);
        return false;
      },
    );
  };
  for (const [wanted, entries] of [
    [true, accepted],
    [false, refused],
  ])
    for (const item of entries) {
      assert.equal(!errors(item).length, wanted, `schema: ${JSON.stringify(item)} ${errors(item)}`);
      assert.equal(await readable(item), wanted, `reader: ${JSON.stringify(item)}`);
    }
});

test('a new draft names the schema, and an earlier one keeps its first line', async () => {
  const schemaComment = installedSchemaComment('corrections', process.cwd());
  const options = {
    evidenceOf: () => 'capture',
    schemaComment: ' yaml-language-server: $schema=x',
    // What a site without deploymentProfiles has.
    profileConfig: resolveDeploymentProfiles(undefined, process.cwd()),
  };
  assert.ok(schemaComment === null || /corrections\.schema\.json$/.test(schemaComment));
  assert.match(hostedDraft([], options).text, /^# yaml-language-server: \$schema=x\n/);
  assert.equal(hostedDraft([], { ...options, existing: 'corrections: []\n' }).text, null);
});
