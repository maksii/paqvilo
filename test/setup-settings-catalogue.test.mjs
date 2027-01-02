// @test-kind contract: the setup workspace lists every configuration key its validators accept, with the saved value.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import YAML from 'yaml';
import { settingsCatalogue } from '../lense/setup/settings-catalogue.mjs';
import { MIRAGE_SETTINGS, parseSetting } from '../mirage/lib/config-keys.mjs';
import { catalogueRoot } from '../lense/config.mjs';
import { resolveProjectConfig } from '../mirage/lib/project-config.mjs';
import { ANALYSIS_LIMITS } from '../lense/analysis/limits.mjs';
import { choiceValue } from '../lense/setup/quick.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { organizationWorkspace } from './helpers/setup-organization.mjs';

const kinds = { catalogue: settingsCatalogue('catalogue'), project: settingsCatalogue('project') };
const all = [...kinds.catalogue, ...kinds.project];

test('every Mirage setting appears with its registered doc, contract and redaction', () => {
  for (const key of Object.keys(MIRAGE_SETTINGS)) {
    // Catalogue-root options belong to Lense; the same key can independently
    // configure Mirage below a site or in a project (for example sourceMaps).
    const entries = all.filter((item) => item.key === key && item.scope !== 'catalogue');
    assert.ok(entries.length, `${key} is missing`);
    for (const entry of entries) {
      assert.equal(entry.doc, MIRAGE_SETTINGS[key].doc);
      assert.equal(entry.contract, MIRAGE_SETTINGS[key].contract ?? null);
      assert.equal(entry.pending, false, `${key} parser is registered`);
    }
  }
  for (const key of ['secrets', 'connections', 'dataverse.applications'])
    assert.ok(
      all.filter((item) => item.key === key).every((item) => item.redact),
      key,
    );
  for (const entry of all) {
    assert.ok(['catalogue', 'site', 'project', 'portal'].includes(entry.scope), entry.key);
    assert.ok(['string', 'number', 'boolean', 'choice', 'list', 'object'].includes(entry.kind), entry.key);
    assert.ok(Number.isInteger(entry.stage) && entry.stage >= 1 && entry.stage <= 10, entry.key);
    assert.ok(entry.doc, entry.key);
  }
});

test('Lense and Mirage source-map controls retain distinct scopes and descriptions', () => {
  const entries = kinds.catalogue.filter((item) => item.key === 'sourceMaps');
  assert.deepEqual(
    entries.map((item) => item.scope),
    ['catalogue', 'site'],
  );
  assert.match(entries[0].doc, /overlaid resources/);
  assert.equal(entries[1].doc, MIRAGE_SETTINGS.sourceMaps.doc);
  assert.equal(kinds.project.find((item) => item.key === 'sourceMaps').doc, MIRAGE_SETTINGS.sourceMaps.doc);
});

test('the option of every choice setting stands for its value, not for its text', () => {
  const choices = all.filter((item) => item.kind === 'choice');
  assert.ok(choices.some((item) => item.choices.some((choice) => typeof choice === 'number')));
  for (const { key, choices: values } of choices)
    for (const choice of values) assert.equal(choiceValue(values, String(choice)), choice, key);
  const typed = [true, false, null, 0];
  for (const choice of typed) assert.equal(choiceValue(typed, String(choice)), choice);
  assert.equal(choiceValue(typed, 'other'), 'other', 'the check of the setting refuses it');
});

// A key the workspace does not list as a setting of its own, and why. A new key in a schema needs a row in
// lense/setup/settings-catalogue.mjs or a reason here.
const UNLISTED = {
  catalogue: {},
  site: { mirage: 'its settings are the Mirage rows' },
  project: {
    default_portal: 'other spelling of defaultPortal',
    referenceEnvironments: 'other spelling of references',
    state_directory: 'other spelling of stateDirectory',
  },
};
const schema = (name) => JSON.parse(fs.readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url)));
const listed = (entries, key) => entries.some((item) => item.key === key || item.key.startsWith(`${key}.`));

test('every catalogue, site and project key of the schemas has a row or a listed reason', () => {
  const catalogue = schema('catalogue');
  const rows = (...scopes) => kinds.catalogue.filter((item) => scopes.includes(item.scope));
  const sections = {
    catalogue: [Object.keys(catalogue.properties), rows('catalogue')],
    site: [Object.keys(catalogue.definitions.site.properties), rows('site')],
    project: [Object.keys(schema('project').properties), kinds.project],
  };
  for (const [name, [keys, entries]] of Object.entries(sections)) {
    assert.deepEqual(
      keys.filter((key) => !listed(entries, key) && !Object.hasOwn(UNLISTED[name], key)),
      [],
      `${name} keys without a row`,
    );
    for (const key of Object.keys(UNLISTED[name]))
      assert.ok(keys.includes(key) && !listed(entries, key), `${name}.${key} no longer needs its reason`);
  }
  // The other direction: a row that is not a Mirage setting names a key the schema still has.
  for (const [name, [keys, entries]] of Object.entries(sections))
    assert.deepEqual(
      entries.map((item) => item.key.split('.')[0]).filter((key) => !MIRAGE_SETTINGS[key] && !keys.includes(key)),
      [],
      `${name} rows without a key`,
    );
  const browser = Object.keys(catalogue.properties.browser.properties);
  assert.deepEqual(
    browser.filter((key) => !listed(rows('catalogue'), `browser.${key}`)),
    [],
  );
});

test('the help of a setting with keys inside names them', () => {
  const doc = (key) => kinds.catalogue.find((item) => item.key === key && item.scope === 'site').doc;
  const named = (key, words) => {
    for (const word of words) assert.match(doc(key), new RegExp(`\\b${word}\\b`), `${key}: ${word}`);
  };
  named('environments', ['url', 'caution', 'baseline', 'scope', 'startPath', 'deploymentProfile', 'sourceProfile']);
  named('webFiles', ['enabled', 'exclude']);
  named('inline', ['enabled', 'kinds', 'minSimilarity', 'injectMissingPageBlocks']);
  named('markup', ['enabled', 'kinds', 'baseline']);
  named('analysis', Object.keys(ANALYSIS_LIMITS));
});

test('the snapshot carries shared organizations and source profiles, secrets as references only', async (t) => {
  const { directory } = await organizationWorkspace(t);
  const state = await new SetupStore({ directory, processEnv: {} }).snapshot();
  const { organizations, sites } = state.layers.shared.values;
  assert.deepEqual(organizations.workshop.portals, ['writers', 'readers']);
  assert.deepEqual(organizations.workshop.secrets, { 'invented-vault/api-key': { kind: 'variable' } });
  assert.equal(sites.writers.sourceProfile, 'default');
  assert.deepEqual(sites.writers.sourceProfiles, { next: { portal: { repo: '../portal-next' } } });
  assert.deepEqual(sites.writers.analysis, { limits: { files: 100000 } });
  assert.deepEqual(
    state.sites.map((site) => site.organization),
    ['workshop', 'workshop'],
  );
  assert.doesNotMatch(JSON.stringify([state.settings, state.layers.shared.values]), /INVENTED_API_KEY/);
});

test('every example parses as YAML, passes its validator and holds no literal secret', async () => {
  for (const entry of all) {
    const value = YAML.parse(entry.example);
    assert.ok(value && typeof value === 'object', entry.key);
    // A connectorScripts sha256 is the public hash of a script's text, not a secret.
    assert.doesNotMatch(
      entry.example.replace(/sha256: "[0-9a-f]{64}"/g, ''),
      /AccountKey=|SharedAccessKey|password\s*[:=]|clientSecret|protectedValue|[A-Za-z0-9+/]{32,}={0,2}/i,
      entry.key,
    );
    const top = entry.key.split('.')[0];
    if (MIRAGE_SETTINGS[top] && entry.scope !== 'catalogue') parseSetting(top, value[top], { base: process.cwd() });
    else if (top === 'organizations')
      catalogueRoot({ sites: { 'invented-portal': { source: '.' }, 'invented-partner': { source: '.' } }, ...value });
    else if (top === 'tenants') {
      const site = (port) => ({ mirage: { runtime: { kind: 'dataverse-api' }, dataverse: { port } } });
      catalogueRoot({ sites: { 'invented-sales': site(8791), 'invented-service': site(8792) }, ...value });
    } else if (entry.scope === 'catalogue') catalogueRoot(value);
    else if (entry.scope === 'site')
      catalogueRoot({
        sites: { invented: top === 'source' || top === 'environments' ? value : { source: '.', ...value } },
      });
    else if (['catalogue', 'extends', 'site'].includes(top))
      // Names a settings file that the project reads; the value is a path or a site id.
      assert.equal(typeof value[top], 'string', top);
    else
      await resolveProjectConfig(
        { version: 2, portals: [{ id: 'invented-portal', path: '.' }], ...value },
        'invented.project.yml',
        { checkSources: false },
      );
  }
  for (const key of ['secrets']) assert.match(all.find((item) => item.key === key).example, /variable:/);
});

test('choices match the parsers that enforce them', () => {
  const check = (key, choices, wrap) => {
    for (const choice of choices) parseSetting(key, wrap(choice));
    assert.throws(() => parseSetting(key, wrap('invented-choice')), new RegExp(`${key}.*(?:must be|requires)`));
  };
  const entry = (key) =>
    kinds.catalogue.find((item) => item.key === key) ?? kinds.project.find((item) => item.key === key);
  for (const key of [
    'solutionOrder',
    'presetMode',
    'presetConfiguration',
    'dataModel',
    'authorizationModel',
    'bootstrapVersion',
  ])
    check(key, entry(key).choices, (value) => value);
  check('runtime', entry('runtime').choices, (kind) => ({ kind }));
  check('simulation', entry('simulation').choices, (level) => ({ level }));
  check('identityProvider', entry('identityProvider').choices, (presentation) => ({ presentation }));
  for (const value of entry('portals').choices) catalogueRoot({ portals: value });
  assert.throws(() => catalogueRoot({ portals: 'invented-choice' }), /portals must be/);
  for (const value of entry('scope').choices) catalogueRoot({ sites: { invented: { scope: value } } });
  assert.throws(() => catalogueRoot({ sites: { invented: { scope: 'invented-choice' } } }), /scope must be/);
});
