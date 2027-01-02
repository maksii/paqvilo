// @test-kind contract: the JSON Schemas of the configuration files accept what the settings parsers accept
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { installedSchemaComment } from '../lense/config-schema-comment.mjs';
import { normalizeCatalogue, validateCatalogue } from '../lense/config-schema.mjs';
import { prepareProject } from '../lense/project-scaffold.mjs';
import { settingsCatalogue } from '../lense/setup/settings-catalogue.mjs';
import { MIRAGE_SETTINGS, catalogueKeys, parseSetting, portalKeys, projectKeys } from '../mirage/lib/config-keys.mjs';
import { validateOperationOverrides } from '../mirage/lib/operation-catalogue.mjs';
import { observedConfig, resolveProjectConfig } from '../mirage/lib/project-config.mjs';
import '../mirage/lib/settings-contracts.mjs';
import { resolveDeploymentProfiles } from '../mirage/lib/deployment-profiles.mjs';
import { startupProfiles } from '../mirage/lib/startup-profiles.mjs';
import { makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
import { SETTING_SHAPES } from '../scripts/config-schema-shapes.mjs';
import { schemaFiles } from '../scripts/config-schemas.mjs';
import { REQUIRED_RELEASE_FILES } from '../scripts/release-check.mjs';
import { schemaErrors } from './helpers/json-schema.mjs';
import { CATALOGUE_SAMPLES, SETTING_SAMPLES } from './helpers/setting-samples.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replaceAll('\r\n', '\n');
const parse = (text) => YAML.parse(text, { merge: true });
const catalogue = JSON.parse(read('schemas/catalogue.schema.json'));
const project = JSON.parse(read('schemas/project.schema.json'));
const portalEntry = project.properties.portals.items.anyOf.find((shape) => shape.properties);
const names = (shape) => Object.keys(shape.properties).sort();
const sorted = (...lists) => [...new Set(lists.flat())].sort();
const settingNames = (shape) => names(shape).filter((key) => Object.hasOwn(MIRAGE_SETTINGS, key));
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const valid = (document, value) => assert.deepEqual(schemaErrors(document, document, value), [], JSON.stringify(value));

test('the packaged schemas are the generated ones', async () => {
  for (const { name, text } of await schemaFiles())
    assert.equal(read(`schemas/${name}`), text, 'run node scripts/config-schemas.mjs');
  assert.ok(JSON.parse(read('package.json')).files.includes('schemas/'));
  for (const name of fs.readdirSync(path.join(ROOT, 'schemas')))
    assert.ok(REQUIRED_RELEASE_FILES.includes(`schemas/${name}`), name);
});

test('every setting is in the schema where the settings table allows it, and nowhere else', () => {
  assert.deepEqual(Object.keys(SETTING_SHAPES).sort(), Object.keys(MIRAGE_SETTINGS).sort());
  assert.deepEqual(names(catalogue.definitions.mirage), sorted(catalogueKeys()));
  assert.deepEqual(settingNames(project), sorted(projectKeys()));
  assert.deepEqual(settingNames(portalEntry), sorted(portalKeys()));
  for (const [document, keys] of [
    [catalogue, catalogueKeys()],
    [project, [...projectKeys(), ...portalKeys()]],
  ])
    for (const key of keys) assert.ok(document.definitions[key].description.startsWith(MIRAGE_SETTINGS[key].doc), key);
});

// A place in one of the files where a part of a sample can stand.
const sites = { type: 'object', additionalProperties: { $ref: '#/definitions/site' } };
const PLACES = [
  [catalogue, catalogue],
  [catalogue, catalogue.definitions.site],
  [catalogue, catalogue.definitions.mirage],
  [catalogue, sites],
  [project, project],
  [project, portalEntry],
];
/** Why a sample is valid in no place: its errors in the place that suits it best. */
function sampleErrors(sample) {
  const results = PLACES.map(([document, shape]) => schemaErrors(document, shape, sample));
  return results.toSorted((a, b) => a.length - b.length)[0];
}

test('every setting that Setup offers is in the schema with a valid example', () => {
  for (const kind of ['catalogue', 'project'])
    for (const { key, example } of settingsCatalogue(kind)) {
      const sample = parse(example);
      assert.deepEqual(Object.keys(sample), [key.split('.')[0]], key);
      assert.deepEqual(sampleErrors(sample), [], key);
    }
});

/** The YAML blocks of a guide, without the indentation of a list, as `{ line, text }`. */
function yamlBlocks(text) {
  const blocks = [];
  let block = null;
  for (const [index, line] of text.split('\n').entries()) {
    const fence = /^( *)```(\w*)/.exec(line);
    if (block && fence) block = null;
    else if (block) block.lines.push(line.slice(block.indent));
    else if (fence) {
      block = { line: index + 1, indent: fence[1].length, lines: [] };
      if (/^ya?ml$/.test(fence[2])) blocks.push(block);
    }
  }
  return blocks.map(({ line, lines }) => ({ line, text: lines.join('\n') }));
}

function markdownFiles(folder) {
  return fs
    .readdirSync(path.join(ROOT, folder), { recursive: true })
    .map((name) => path.join(folder, name))
    .filter((file) => file.endsWith('.md'));
}

// Blocks that show another file than a catalogue or a project file, by guide and first key.
const OTHER_FILES = new Set([
  'accepted-findings.md acceptedFindings', // a file of accepted findings
  'corrections.md corrections', // a file of corrections
  'deployment-profiles.md adx_webfile', // a deployment profile of the export
  'deployment-profiles.md dev', // one entry of deploymentProfiles.profiles
  'docker.md services', // a compose file
]);

test('every configuration sample of the guides validates', () => {
  const guides = [...markdownFiles('docs'), ...markdownFiles('mirage/docs'), ...markdownFiles('templates/project')];
  let checked = 0;
  for (const file of [...guides, 'README.md', 'mirage/README.md'])
    for (const { line, text } of yamlBlocks(read(file))) {
      const sample = parse(text);
      // A comment alone, or a list: no configuration file is a list.
      if (!isMap(sample) || OTHER_FILES.has(`${path.basename(file)} ${Object.keys(sample)[0]}`)) continue;
      assert.deepEqual(sampleErrors(sample), [], `${file}:${line} (list another kind of file in OTHER_FILES)`);
      checked += 1;
    }
  assert.ok(checked > 40, `only ${checked} samples were found`);
});

test('the shipped configuration files validate and name a schema that exists', () => {
  valid(catalogue, parse(read('paqvilo.config.yml')));
  valid(catalogue, parse(read('templates/project/configuration.example.yml')));
  for (const example of ['examples/project', 'examples/implicit-grant']) {
    const text = read(`${example}/paqvilo.config.yml`);
    valid(catalogue, parse(text));
    const [, schema] = /^# yaml-language-server: \$schema=(\S+)\n/.exec(text);
    assert.deepEqual(JSON.parse(read(path.join(example, schema))), catalogue);
  }
});

test('a misspelled key fails at every level', () => {
  const application = { appId: '11111111-1111-4111-8111-111111111111', displayName: 'Sample' };
  for (const [document, value, key] of [
    [catalogue, { sourceroot: '.' }, 'sourceroot'],
    [catalogue, { sites: { web: { sorce: 'export' } } }, 'sorce'],
    [catalogue, { sites: { web: { mirage: { prot: 8787 } } } }, 'prot'],
    [catalogue, { defaults: { mirage: { trace: { levels: 'full' } } } }, 'levels'],
    [catalogue, { browser: { chanel: 'msedge' } }, 'chanel'],
    [project, { version: 2, stateFiles: 'state.json' }, 'stateFiles'],
    [project, { version: 2, browser: { profiles: 'api' } }, 'profiles'],
    [project, { version: 2, portals: [{ path: './portal', observd: {} }] }, 'observd'],
    [project, { version: 2, dataverse: { applications: [{ ...application, role: [] }] } }, 'role'],
    [project, { version: 2, platform: { MaxUploadFilesize: 1, evidence: 'Invented' } }, 'MaxUploadFilesize'],
    [project, { version: 2, observed: { loginpath: '/SignIn' } }, 'loginpath'],
  ])
    assert.match(schemaErrors(document, document, value).join('\n'), new RegExp(`\\.${key}: unknown key`));
});

test('the short forms, a cleared value and a personal file with one setting validate', () => {
  for (const [document, value] of [
    [catalogue, { sites: { web: { environments: { dev: 'https://web.example.test' } } } }],
    [catalogue, { sites: { web: { mirage: { port: null, preset: null, project: null } } } }],
    [catalogue, { browser: { channel: 'chrome' } }],
    // A startup profile may extend one of the site or one of defaults.mirage.
    [
      catalogue,
      {
        defaults: { mirage: { profiles: { base: { nodeHeapMb: 4096 } } } },
        sites: { web: { mirage: { profiles: { api: { extends: 'base' } } } } },
      },
    ],
    [project, { version: 2, portals: ['./portal'], solutions: ['./solution'], dataPacks: ['./pack.mjs'] }],
    [project, { port: 8795, browser: { profile: 'api-second-checkout' } }],
    [project, { dataverse: { tds: { enabled: false } }, stateFile: null }],
    [project, { observed: { loginPath: '/SignIn', evidence: 'Invented' } }],
    [project, { observed: { firewall: { mode: 'prevention', customRules: [] } } }],
    [project, { observed: { loginPath: '/SignIn', evidence: { loginPath: 'Invented' } } }],
    [project, { observed: { loginPath: '/SignIn', evidence: { loginpath: 'Invented' } } }],
  ])
    assert.deepEqual(schemaErrors(document, document, value), [], JSON.stringify(value));
});

// The comparison with the parsers. Every word of their sources is tried as a key of every closed mapping and as the
// value of every choice, so that a key or a choice that is added to a parser and not to the schema is found.
const PARSER_SOURCES = (() => {
  const settings = 'mirage/lib/';
  const imports = ['config-keys.mjs', 'settings-contracts.mjs'].flatMap((file) =>
    [...read(settings + file).matchAll(/from '\.\/([\w-]+\.mjs)'/g)].map(([, name]) => settings + name),
  );
  const others = ['canvas-display', 'dataverse-attribute-context', 'edge-access', 'operation-catalogue'];
  return [
    ...new Set([
      ...imports,
      ...['config-keys', 'platform-setting-definitions', 'project-config', ...others].map(
        (name) => `${settings}${name}.mjs`,
      ),
      ...['analysis/limits', 'browser-settings', 'config-schema'].map((name) => `lense/${name}.mjs`),
    ]),
  ].map(read);
})();
const code = PARSER_SOURCES.join('\n').replaceAll(/^\s*(?:\/\/|\*|\/\*).*$/gm, '');
const WORDS = [
  ...new Set([
    ...[...code.matchAll(/'([A-Za-z][\w.:-]*)'/g)].map(([, word]) => word),
    ...[...code.matchAll(/\.([A-Za-z]\w*)|\b([A-Za-z]\w*)(?=\s*[:,}=])/g)].map(([, member, name]) => member ?? name),
  ]),
];

/** Whether `run` does not throw. A stack trace of each refusal would take most of the time of these tests. */
const accepts = (run) => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  try {
    run();
    return true;
  } catch {
    return false;
  } finally {
    Error.stackTraceLimit = limit;
  }
};

/** The parts of a sample that its own definition describes; a setting it refers to has a sample of its own. */
function parts(document, shape, sample) {
  const found = [];
  const errors = schemaErrors(document, shape, sample, {
    visit: (part) => found.push(part),
    follow: (name) => !Object.hasOwn(MIRAGE_SETTINGS, name),
  });
  assert.deepEqual(errors, [], JSON.stringify(sample));
  return found;
}
const isClosed = (shape) => shape.additionalProperties === false;

/**
 * Tries `value` at `target[key]` of the sample and restores it. Answers whether the parser accepts it, and whether the
 * parser alone does. Both are asked before the value is restored.
 */
function attempt({ document, shape, sample, run }, target, key, value) {
  const had = Object.hasOwn(target, key),
    before = target[key];
  target[key] = value;
  const parser = accepts(() => run(sample));
  const parserOnly = parser && schemaErrors(document, shape, sample).length > 0;
  if (had) target[key] = before;
  else delete target[key];
  return { parser, parserOnly };
}

/** Differences between the keys the parser takes and the keys of the schema at every closed mapping of the sample. */
function keyDifferences(subject, found, { except = () => false } = {}) {
  const differences = [];
  for (const { shape, value, at } of found.filter((part) => isClosed(part.shape) && isMap(part.value)))
    for (const word of new Set([...WORDS, ...Object.keys(shape.properties)])) {
      if (Object.hasOwn(value, word) || except(at, word)) continue;
      const known = Object.hasOwn(shape.properties, word);
      const { parser, parserOnly } = attempt(subject, value, word, undefined);
      if (parserOnly) differences.push(`${at}.${word}: only the parser knows this key`);
      if (!parser && known) differences.push(`${at}.${word}: only the schema knows this key`);
    }
  return differences;
}

/** Values that the parser accepts and the schema refuses: every word for a choice, the edges of a range for a number. */
function valueDifferences(subject, found, { except = () => false } = {}) {
  const differences = [];
  for (const { shape, parent, key, at } of found) {
    if (!parent || except(at)) continue;
    const words = shape.enum?.some((value) => typeof value === 'string') ? WORDS : [];
    const edges = [shape.minimum, shape.maximum].filter((edge) => edge !== undefined);
    for (const value of [...words, ...edges.flatMap((edge) => [edge - 1, edge, edge + 1])]) {
      if (attempt(subject, parent, key, value).parserOnly) differences.push(`${at}: the parser accepts ${value}`);
    }
  }
  return differences;
}

/** Every closed mapping of a shape, without those behind a reference to another definition, by its content. */
function closedMappings(shape, at, found = new Map()) {
  if (isClosed(shape)) found.set(JSON.stringify(shape), at);
  const nested = [
    ...Object.entries(shape.properties ?? {}),
    ...Object.entries(shape.patternProperties ?? {}),
    ...(isMap(shape.additionalProperties) ? [['*', shape.additionalProperties]] : []),
    ...(shape.items ? [['[]', shape.items]] : []),
    ...(shape.anyOf ?? []).map((alternative) => ['', alternative]),
  ];
  for (const [key, child] of nested) closedMappings(child, `${at}.${key}`, found);
  return found;
}
function assertAllSampled(shape, at, found) {
  const sampled = new Set(found.map((part) => JSON.stringify(part.shape)));
  const missing = [...closedMappings(shape, at)].filter(([content]) => !sampled.has(content)).map(([, place]) => place);
  assert.deepEqual(missing, [], 'add a sample with this mapping to test/helpers/setting-samples.mjs');
}

const copy = (value) => JSON.parse(JSON.stringify(value));
const folder = path.join(os.tmpdir(), 'paqvilo-sample');
const parserOf = (key) => (value) => {
  parseSetting(key, value, { base: folder });
  // For these two the parser of the table only looks at the outside; the runtime and the project loader read the rest.
  if (key === 'operations') validateOperationOverrides(value);
  // A site names its deployment profiles, which makes the values of each profile complete.
  if (key === 'observed')
    observedConfig(value, 'observed', {
      deploymentProfiles: { profiles: Object.fromEntries(Object.keys(value?.profiles ?? {}).map((id) => [id, {}])) },
    });
};

test('every setting has a sample', () => {
  assert.deepEqual(Object.keys(SETTING_SAMPLES).sort(), Object.keys(MIRAGE_SETTINGS).sort());
});

test('enhanced Read observations cannot conflict for the same role and privilege', () => {
  const grant = { webRoleId: 'aaaaaaaa-1111-4111-8111-111111111111', privilege: 'prvReadAccount', state: 'missing' };
  const duplicate = { webRoleId: grant.webRoleId.toUpperCase(), privilege: 'prvreadaccount', state: 'granted' };
  assert.throws(() => observedConfig({ enhancedReadGrants: [grant, duplicate] }), /repeats a web role/);
  assert.throws(() => observedConfig({ enhancedReadGrants: Array(5001).fill(grant) }), /at most 5000/);
});

for (const [key, samples] of Object.entries(SETTING_SAMPLES))
  test(`${key}: the schema knows the keys and the values that the parser accepts`, () => {
    const document = catalogueKeys().includes(key) ? catalogue : project;
    const shape = document.definitions[key];
    const run = parserOf(key);
    const all = [];
    for (const original of samples) {
      const sample = copy(original);
      run(sample);
      const found = parts(document, shape, sample);
      const subject = { document, shape, sample, run };
      // Evidence may name only the settings of its own block, which a schema cannot say. The other two need a value.
      const observedException = (at, word) =>
        key === 'observed' &&
        (at === '.evidence' || ['dataverseAttributeErrorContexts', 'webApiWildcardExpiresAt'].includes(word));
      // The parser refuses every value of these two for another kind of operation, but not the bare key.
      const flowSetting = (at, word) =>
        key === 'operations' && !at.startsWith('.cloud-flow:') && ['activation', 'steps'].includes(word);
      const except = (at, word) => observedException(at, word) || flowSetting(at, word);
      assert.deepEqual([...keyDifferences(subject, found, { except }), ...valueDifferences(subject, found)], []);
      all.push(...found);
    }
    assertAllSampled(shape, key, all);
  });

test('the catalogue: the schema knows the keys and the values that the loader accepts', () => {
  const all = [];
  for (const original of CATALOGUE_SAMPLES) {
    const sample = copy(original);
    validateCatalogue(sample);
    const found = parts(catalogue, catalogue, sample);
    const subject = { document: catalogue, shape: catalogue, sample, run: validateCatalogue };
    const keys = keyDifferences(subject, found, {
      // The loader refuses their values here: the sites of an organization keep their project files and ports.
      except: (at, word) => at === '.organizations.shared' && ['port', 'project'].includes(word),
    });
    // resolveDevTargets checks the channel after the command line and .env have had their say.
    const values = valueDifferences(subject, found, { except: (at) => at === '.browser.channel' });
    assert.deepEqual([...keys, ...values], []);
    all.push(...found);
  }
  for (const [at, shape] of [
    ['catalogue', catalogue],
    ['site', catalogue.definitions.site],
    ['mirage', catalogue.definitions.mirage],
  ])
    assertAllSampled(shape, at, all);
  valid(catalogue, normalizeCatalogue({ sites: { web: { environments: { dev: 'https://web.example.test' } } } }, 'c'));
});

test('the schemas refuse what the parsers refuse by a fixed pattern or list', () => {
  const service = (settings) => [{ name: 'worker', command: ['node', 'a.mjs'], port: 0, ...settings }];
  const profile = (settings) => ({ team: settings });
  const [bus, files] = [
    (settings) => ({ messaging: { local: { kind: 'local-queue', ...settings } } }),
    (settings) => ({ storage: { files: { kind: 'azurite', connectionString: 'env:SAMPLE', ...settings } } }),
  ];
  const guid = '11111111-1111-4111-8111-111111111111';
  // Setting, how a value stands in it, values that both accept and values that both refuse.
  const cases = [
    [
      'observed',
      (privilege) => ({ enhancedReadGrants: [{ webRoleId: guid, privilege, state: 'missing' }] }),
      ['prvReadAccount', 'prvReadx_item'],
      ['prvWriteAccount', 'prvRead', '*', 'prvReadx item'],
    ],
    [
      'observed',
      (state) => ({ enhancedReadGrants: [{ webRoleId: guid, privilege: 'prvReadAccount', state }] }),
      ['missing', 'granted', 'invalid-filter'],
      ['denied', 'unknown'],
    ],
    [
      'preStart',
      (input) => [{ command: ['node', 'a.mjs'], inputs: ['a', input], outputs: ['b'] }],
      ['src', '../shared', '..', '!../shared/obj', 'src/..', '../src/**/*.cs', '!src/**', 'a b'].map((path) => ({
        sourceRoot: path,
      })),
      [
        ...['/src', '!/src', '\\src', '\\\\host\\src', 'C:\\src', 'c:src', '!C:/src'],
        ...['src/*/..', '!src/**/../a', 'a?\\..', '', ' ', '!', '! ', 'a\nb', 'a\0', 1, null, ['src']],
      ]
        .map((path) => ({ sourceRoot: path }))
        .concat({ sourceRoot: 'src', other: true }, { source: 'src' }, {}, 1),
    ],
    ['companionServices', (logFile) => service({ logFile }), ['a.log', 'logs/My out.LOG', 'a\\b.log', true]],
    [
      'companionServices',
      (logFile) => service({ logFile }),
      [],
      ['out.txt', '../a.log', 'a/./b.log', '/a.log', 'C:\\a.log'],
    ],
    ['companionServices', (name) => service({ name }), ['a', 'Worker-2'], ['', '-a', 'a.b', 'a'.repeat(65)]],
    ['companionServices', (part) => service({ command: ['node', part] }), ['', 'a b'], ['a\nb', 'a\0']],
    ['companionServices', (key) => service({ env: { [key]: 'one' } }), ['SAMPLE', 'a.b'], ['A=B', 'A\0']],
    ['companionServices', (value) => service({ env: { SAMPLE: value } }), ['', 'a\nb'], ['a\0b']],
    ['companionServices', (key) => service({ passEnv: [key] }), ['SAMPLE_ROOT', '_a1', 'PORTAL', 'Nodes']],
    [
      'companionServices',
      (key) => service({ passEnv: [key] }),
      [],
      [
        ...['1A', 'A-B', 'Path', 'PORT', 'node_options', 'MIRAGE_ORIGIN', 'paqvilo_x', 'LD_A', 'dyld_a', 'COMPLUS_A'],
        ...[
          'DOTNET_STARTUP_HOOKS',
          '__proto__',
          'constructor',
          'prototype',
          'env',
          'BASH_ENV',
          'PYTHONPATH',
          'RUBYOPT',
        ],
        ...['PERL5OPT', 'JAVA_TOOL_OPTIONS', 'PATHEXT', 'ComSpec', 'SystemRoot'],
      ],
    ],
    ['companionServices', (readinessPath) => service({ readinessPath }), ['/', '/ready?a=1'], ['ready', '']],
    [
      'companionServices',
      (url) => service({ rewriteFrom: [url] }),
      ['https://a.example.test/', 'https://a.example.test'],
      ['https://a.example.test/?a=1', 'https://a.example.test/#a', 'https:\\\\a.example.test\\'],
    ],
    [
      'companionServices',
      (to) => service({ pluginOutbound: { rewrites: [{ from: 'https://a.example.test/', to }] } }),
      ['${origin}/api/', '${dataverseOrigin}/', 'http://127.0.0.1:81/'],
      ['${origin}/?a=1'],
    ],
    [
      'companionServices',
      (clientId) => service({ clientId, entraAuthority: 'local' }),
      [guid, 'sample.app'],
      ['a b', `{${guid}}`],
    ],
    ['companionServices', (id) => service({ managedIdentity: id }), [guid, true], [`{${guid}}`, 'sample']],
    ['companionServices', (group) => service({ operationGroups: [group] }), ['no-mail'], ['no mail']],
    [
      'companionServices',
      (key) => service({ environmentVariables: { [key]: 'one' } }),
      ['x_Url', 'x.y'],
      ['1x', 'x-y', '_x'],
    ],
    [
      'operations',
      (key) => ({ [key]: { mode: 'disabled' } }),
      ['cloud-flow:1', `plugin-step:{${guid}}`, 'server-logic:Sample'],
      ['flow:1', 'cloud-flow:', 'cloud-flow:a b', 'Cloud-flow:1', 'x cloud-flow:1', `plugin-step:${'a'.repeat(251)}`],
    ],
    ['operations', (mode) => ({ 'plugin-step:1': { mode } }), ['clr', 'mock'], ['exported', 'off']],
    ['operations', (mode) => ({ 'cloud-flow:1': { mode } }), ['exported', 'handler'], ['clr', 'off']],
    ['operations', (mode) => ({ 'server-logic:1': { mode } }), ['exported'], ['clr']],
    [
      'operations',
      (key) => ({ [key]: { mode: 'mock', activation: 'local-enabled' } }),
      ['cloud-flow:1'],
      ['plugin-step:1'],
    ],
    ['operations', (key) => ({ [key]: { mode: 'mock', steps: {} } }), ['cloud-flow:1'], ['server-logic:1']],
    ['operationGroups', (name) => ({ [name]: {} }), ['no-mail', '1.a'], ['no mail', '-a']],
    ['profiles', (name) => ({ [name]: {} }), ['team-a', '1.a'], ['team a', '-a', '']],
    ['profiles', (preset) => profile({ preset }), ['core'], ['a b', '_a']],
    ['profiles', (key) => profile({ [key]: 'a b' }), [], ['defaultPersona', 'deploymentProfile']],
    ['profiles', (group) => profile({ personaGroups: [group] }), ['review'], ['a b']],
    ['profiles', (startPath) => profile({ startPath }), ['/', '/a?b=1#c'], ['a', '//a', '/a\\b', '/a\nb']],
    [
      'profiles',
      (dataset) => profile({ datasets: [dataset] }),
      ['common', { id: 'a', pack: 'b' }],
      ['a b', { id: '_a' }],
    ],
    ['profiles', (key) => profile({ environmentVariables: { [key]: 1 } }), ['x_Url'], ['x-y']],
    ['profiles', (key) => profile({ providers: { [key]: {} } }), ['storage'], ['storages']],
    ['providers', (id) => ({ storage: { [id]: { kind: 'local-disk' } } }), ['files-2'], ['Files', '2a']],
    ['providers', (kind) => ({ storage: { files: { kind } } }), ['pack:a/b'], ['pack:', 'pack:a', 'disk']],
    ['providers', (value) => files({ connectionString: value }), ['env:SAMPLE_1'], ['env:', 'env:1', 'env:a b', 'x']],
    ['providers', (container) => files({ container }), ['abc', 'a-b-c'], ['ab', 'A-b', 'a--b', 'a'.repeat(64)]],
    ['providers', (kind) => ({ messaging: { bus: { kind } } }), ['pack:@a/b'], ['pack:a', 'queue']],
    ['providers', (id) => ({ messaging: { [id]: { kind: 'local-queue' } } }), ['bus-2'], ['Bus']],
    ['providers', (target) => ({ messaging: { endpoints: { orders: target } } }), ['local/a/b'], ['orders', 'local/']],
    ['providers', (name) => bus({ queues: { [name]: {} } }), ['orders.new'], ['a b', '-a', 'a/b']],
    ['providers', (name) => bus({ topics: { a: { subscriptions: { [name]: {} } } } }), ['audit'], ['a/b']],
    ['providers', (kind) => ({ outbox: { kind } }), ['local', 'pack:a'], ['pack:', 'pack:a/b']],
    ['providers', (account) => ({ azureEndpoints: { storage: { account } } }), ['files1'], ['ab', 'Files']],
    ['preset', (preset) => preset, ['core', '_a.b'], ['a b', '']],
    ['environmentVariables', (key) => ({ [key]: 1 }), ['x_Url'], ['x-y']],
  ];
  for (const [key, place, good, bad = []] of cases)
    for (const document of [catalogue, project]) {
      const shape = document.definitions[key];
      if (!shape) continue;
      for (const [value, expected] of [...good.map((item) => [item, true]), ...bad.map((item) => [item, false])]) {
        const setting = place(value);
        const about = `${document.title}, ${key}: ${JSON.stringify(setting)}`;
        assert.equal(
          accepts(() => parserOf(key)(copy(setting))),
          expected,
          `parser of ${about}`,
        );
        assert.equal(schemaErrors(document, shape, setting).length === 0, expected, `schema of ${about}`);
      }
    }
});

test('a project file: the schema knows the keys that the loader accepts', async () => {
  const file = path.join(folder, 'project.yml');
  const base = { version: 2, runtime: { kind: 'dataverse-api' } };
  const load = (raw) => resolveProjectConfig(raw, file, { checkSources: false });
  const accepted = [];
  for (const word of new Set([...WORDS, ...names(project)]))
    if (
      Object.hasOwn(base, word) ||
      (await load({ ...base, [word]: undefined }).then(
        () => true,
        () => false,
      ))
    )
      accepted.push(word);
  assert.deepEqual(accepted.sort(), names(project));
});

test('the entries of a project file: the schema knows every key that the loader reads', async () => {
  const entries = {
    portals: { id: 'web', path: './portal' },
    solutions: { id: 'core', path: './solution' },
    references: { id: 'dev', origin: 'https://web.example.test' },
    dataPacks: { id: 'sample', module: './pack.mjs' },
  };
  const reads = Object.fromEntries(Object.keys(entries).map((key) => [key, new Set()]));
  const recorded = Object.entries(entries).map(([key, entry]) => [
    key,
    [
      new Proxy(entry, {
        get(target, name) {
          if (typeof name === 'string') reads[key].add(name);
          return target[name];
        },
      }),
    ],
  ]);
  const raw = { version: 2, ...Object.fromEntries(recorded) };
  await resolveProjectConfig(raw, path.join(folder, 'project.yml'), { checkSources: false });
  for (const [key, used] of Object.entries(reads)) {
    const shape = project.properties[key].$ref ? project.definitions[key] : project.properties[key];
    const entry = shape.items.properties
      ? shape.items
      : shape.items.anyOf.find((alternative) => alternative.properties);
    assert.ok(used.size >= 2, key);
    assert.deepEqual(
      [...used].filter((name) => !Object.hasOwn(entry.properties, name)),
      [],
      key,
    );
  }
});

test('a profile that extends null is refused by the schemas as the loaders refuse it', () => {
  const startup = { profiles: { base: {}, own: { extends: null } } };
  const deployment = {
    deploymentProfiles: { profiles: { base: { pages: 'base.yml' }, own: { extends: null, pages: 'own.yml' } } },
  };
  for (const mirage of [startup, deployment]) {
    const site = { sites: { contoso: { source: 'portal', environments: { local: 'http://127.0.0.1:1' }, mirage } } };
    assert.notDeepEqual(schemaErrors(catalogue, catalogue, site), [], JSON.stringify(mirage));
  }
  const portal = { version: 2, portals: [{ id: 'main', path: 'portal', ...deployment }] };
  assert.notDeepEqual(schemaErrors(project, project, portal), []);
  assert.throws(() => resolveDeploymentProfiles(deployment.deploymentProfiles, ROOT), /extends/);
  assert.throws(() => startupProfiles(startup.profiles, 'profiles', ROOT), /extends/);
});

test('new files name the schema of the installed package', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-config-schemas-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'new-project');
  await prepareProject(target, { name: 'contoso', noPack: true, noVscode: true, sites: ['portal'] });
  const text = fs.readFileSync(path.join(target, 'paqvilo.config.yml'), 'utf8');
  assert.match(text, /^# yaml-language-server: \$schema=\.\/node_modules\/paqvilo\/schemas\/catalogue\.schema\.json\n/);
  valid(catalogue, parse(text));

  const nested = path.join(target, '.paqvilo', 'mirage');
  assert.equal(installedSchemaComment('project', nested), null, 'no comment before the package is installed');
  const installed = path.join(target, 'node_modules/paqvilo/schemas');
  fs.mkdirSync(installed, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'schemas/project.schema.json'), path.join(installed, 'project.schema.json'));
  const prefix = ' yaml-language-server: $schema=';
  const schema = 'node_modules/paqvilo/schemas/project.schema.json';
  assert.equal(installedSchemaComment('project', target), `${prefix}./${schema}`);
  assert.equal(installedSchemaComment('project', nested), `${prefix}../../${schema}`);
});
