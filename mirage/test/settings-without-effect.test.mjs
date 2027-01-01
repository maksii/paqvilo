// @test-kind contract: a value of a configuration file that applies anyway is reported with its line, and the reported ones can be deleted together (docs/configuration.md)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from '../../test/helpers/yaml.mjs';
import { createSimulator } from '../api.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { settingsWithoutEffect } from '../lib/settings-without-effect.mjs';
import { replacedPresetMode, startupPresetChoice } from '../lib/config-keys.mjs';
import { loadProjectConfig } from '../lib/project-config.mjs';
import { loadCatalogue, resolveMirageConfig } from '../../lense/config.mjs';
import { createFixture, tempDirSync } from '../../test/fixture.mjs';

async function folderOf(t, files) {
  const root = tempDirSync('settings-without-effect-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(root, name), text);
  return root;
}

async function catalogueSettings(t, text, personal) {
  const root = await folderOf(t, {
    'paqvilo.config.yml': text,
    ...(personal && { 'paqvilo.config.local.yml': personal }),
  });
  const catalogue = loadCatalogue({ config: path.join(root, 'paqvilo.config.yml') }, {});
  return { root, catalogue, findings: await settingsWithoutEffect({ catalogue }) };
}
const named = (findings) =>
  Object.fromEntries(findings.map(({ file, settings }) => [path.basename(file), settings.map((one) => one.setting)]));

const site = (mirage, rest = '') =>
  `sites:\n  contoso:\n    source: portal\n    environments: { dev: https://contoso.example }\n${rest}    mirage: ${JSON.stringify(mirage)}\n`;

test('a value equal to the default or to an inherited one is named with its line', async (t) => {
  const { root, findings } = await catalogueSettings(
    t,
    `panel: false
liveReload: true
defaults:
  scope: all
  mirage:
    uploadedAssemblies: clr
    startupTimeout: 300000
    trace: { level: summary, traces: 900 }
sites:
  contoso:
    source: portal
    environments: { dev: https://contoso.example }
    analysis: { limits: { fileBytes: 2097152, entries: 200000 } }
    mirage:
      startupTimeout: 300000
      compat: { footerSpacing: false, blockUi: true }
      profiles:
        base: { startPath: /orders, nodeHeapMb: 2048 }
        team: { extends: base, startPath: /orders, nodeHeapMb: 4096, startupTimeout: 300000 }
`,
    'panel: false\nliveReload: false\n',
  );
  assert.deepEqual(
    findings.map(({ code, severity, file, settings }) => [
      code,
      severity,
      path.relative(root, file),
      settings.map(({ setting, line, column }) => `${line}:${column} ${setting}`),
    ]),
    [
      [
        'SETTING_WITHOUT_EFFECT',
        'info',
        'paqvilo.config.yml',
        [
          '2:1 liveReload',
          '4:3 defaults.scope',
          '6:5 defaults.mirage.uploadedAssemblies',
          '8:14 defaults.mirage.trace.level',
          '13:27 sites.contoso.analysis.limits.fileBytes',
          '15:7 sites.contoso.mirage.startupTimeout',
          '16:39 sites.contoso.mirage.compat.blockUi',
          '19:32 sites.contoso.mirage.profiles.team.startPath',
          '19:70 sites.contoso.mirage.profiles.team.startupTimeout',
        ],
      ],
      ['SETTING_WITHOUT_EFFECT', 'info', 'paqvilo.config.local.yml', ['1:1 panel']],
    ],
  );
  assert.match(
    findings[0].message,
    /^paqvilo\.config\.yml states 9 values .*sites\.contoso\.mirage\.startupTimeout \(line 15\)/,
  );
  assert.match(findings[1].message, /^paqvilo\.config\.local\.yml states a value .*: panel \(line 1\)\. Delete it /);
});

test('every reported value can be deleted at once', async (t) => {
  const text = site({
    startupTimeout: 120000,
    presetMode: 'always',
    render: { timeLimitMs: 60000 },
    trace: { level: 'summary', traces: 500, persist: true },
    port: 8791,
  });
  const { catalogue, findings } = await catalogueSettings(t, `defaults: { mirage: { presetMode: always } }\n${text}`);
  const document = YAML.parseDocument(await fs.readFile(catalogue.configFile, 'utf8'));
  for (const { setting } of findings[0].settings) document.deleteIn(setting.split('.'));
  const again = await catalogueSettings(t, String(document));
  assert.deepEqual(again.findings, []);
  assert.deepEqual(again.catalogue.sites.contoso.mirage, { trace: { persist: true }, port: 8791 });
});

test('a value that decides something is not reported', async (t) => {
  const { findings } = await catalogueSettings(
    t,
    `defaults: { mirage: { uploadedAssemblies: placeholder, logs: { retain: 50 } } }
${site({
  uploadedAssemblies: 'clr', // the default again, over another inherited value
  logs: { retain: 2000 },
  startupTimeout: 5000,
  // Places to fill in.
  localResources: [],
  solutionRoots: [],
  preStart: [],
  // Derived without the setting: from the command, the machine, the organization row or the export.
  port: 8787,
  nodeHeapMb: 4096,
  dataModel: 'enhanced',
  platform: { QueryLinkEntityLimit: 15, evidence: 'recorded on the test organization' },
  // Has a finding of its own.
  observed: { loginPath: '/signin', evidence: 'recorded on the test site' },
})}`,
    'sites: { contoso: { mirage: { startupTimeout: 120000 } } }\n',
  );
  assert.deepEqual(findings, []);
});

test('a project file is compared with the catalogue it extends and with the defaults', async (t) => {
  const root = await folderOf(t, {
    'paqvilo.config.yml': `sites:
  api:
    mirage:
      runtime: { kind: dataverse-api }
      preStart: [[node, build.mjs]]
      uploadedAssemblies: placeholder
      solutionRoots: [solution]
`,
    'api.yml': `version: 2
extends: paqvilo.config.yml
site: api
preStart: [[node, build.mjs]]
uploadedAssemblies: clr
watch: true
companionServices:
  - &local
    name: orders
    command: [node, orders.mjs]
    cwd: .
    port: 0
    admin: true
    outbound: loopback-only
    logFile: true
  - <<: *local
    name: prices
`,
    'api.local.yml': 'uploadedAssemblies: clr\nwatch: false\n',
  });
  const project = await loadProjectConfig(path.join(root, 'api.yml'), { checkSources: false });
  const found = named(await settingsWithoutEffect({ project }));
  const service = ['cwd', 'port', 'admin'].map((name) => 'companionServices[0].' + name);
  assert.deepEqual(found['api.yml'], ['preStart', 'watch', ...service]);
  assert.deepEqual(found['api.local.yml'], ['uploadedAssemblies']);
});

// What a site gets for each setting that it leaves out, as docs/configuration.md says.
const DEFAULTS = {
  confinePortalPages: false,
  externalAssets: false,
  identityProvider: {
    newUser: 'auto',
    presentation: 'page',
    title: 'Choose a local persona',
    description: 'Choose the identity for this browser session. This is a local simulation; no credentials are used.',
    accentColor: '#315bd5',
  },
  logs: { retain: 2000 },
  personaContexts: { maxInstances: 4 },
  presetConfiguration: 'data-only',
  presetMode: 'always',
  render: { timeLimitMs: 60000 },
  runtime: { kind: 'power-pages' },
  solutionOrder: 'derived',
  sourceMaps: true,
  startupTimeout: 120000,
  trace: { level: 'summary', traces: 500, spansPerTrace: 2000, payloadBytes: 16384, persist: false },
  uploadedAssemblies: 'clr',
};

test('a stated default is found for every setting that has one, and is what a site without the setting gets', async (t) => {
  const unset = resolveMirageConfig({}, { configDir: process.cwd(), sourceRoot: process.cwd() });
  const { presetMode, presetConfiguration } = startupPresetChoice({}, { catalogue: unset });
  assert.deepEqual([presetMode, presetConfiguration], [DEFAULTS.presetMode, DEFAULTS.presetConfiguration]);
  for (const [key, value] of Object.entries(DEFAULTS)) if (unset[key] != null) assert.deepEqual(unset[key], value, key);
  const { findings } = await catalogueSettings(t, site({ ...DEFAULTS, port: 8791 }));
  assert.deepEqual(
    findings[0].settings.map(({ setting }) => setting.split('.')[3]).sort(),
    Object.keys(DEFAULTS).sort(),
  );
});

/** The output of a command on a site with these Mirage settings. */
async function inspected(t, args, mirage) {
  const fixture = createFixture();
  t.after(() => fixture.cleanup());
  const root = await folderOf(t, {
    'paqvilo.config.yml': site(mirage).replace('source: portal', `source: ${JSON.stringify(fixture.dir)}`),
  });
  let text = '';
  const stdout = { write: (chunk) => (text += chunk) };
  const config = path.join(root, 'paqvilo.config.yml');
  const [command, ...options] = args;
  await runMirageCommand([command, '--config', config, '--site', 'contoso', ...options], { stdout, stderr: stdout });
  return text;
}

test('inspect and preflight name the values', async (t) => {
  for (const args of [['inspect', '--json'], ['preflight', '--json'], ['preflight']]) {
    const text = await inspected(t, args, { uploadedAssemblies: 'clr', logs: { retain: 50 } });
    assert.match(text, /SETTING_WITHOUT_EFFECT/, args.join(' '));
    assert.match(text, /sites\.contoso\.mirage\.uploadedAssemblies \(line 5\)/);
  }
});

test('a stated presetMode that the selected profile replaces is reported, and --preset-mode is the way to it', async (t) => {
  const catalogue = {
    preset: 'contact-demo',
    presetMode: 'always',
    profiles: { 'team-a': { startPath: '/' }, empty: {} },
  };
  const profile = 'team-a';
  const [finding, ...others] = replacedPresetMode({ profile }, { catalogue });
  assert.deepEqual(others, []);
  assert.deepEqual([finding.code, finding.severity], ['PRESET_MODE_REPLACED_BY_PROFILE', 'info']);
  assert.match(
    finding.message,
    /presetMode: always has no effect with the startup profile team-a.*--preset-mode always/,
  );
  // The start is what it was: a profile keeps the data of an existing state.
  assert.equal(startupPresetChoice({ profile }, { catalogue }).presetMode, 'bootstrap');
  assert.equal(startupPresetChoice({ profile, 'preset-mode': 'always' }, { catalogue }).presetMode, 'always');
  for (const [args, sources] of [
    [{}, { catalogue }],
    [{ profile, 'preset-mode': 'always' }, { catalogue }],
    [{ profile }, { catalogue: { ...catalogue, presetMode: 'bootstrap' } }],
    [{ profile }, { catalogue: { ...catalogue, presetMode: null } }],
    // Without a preset there is no mode to choose.
    [{ profile: 'empty' }, { catalogue: { ...catalogue, preset: null } }],
  ])
    assert.deepEqual(replacedPresetMode(args, sources), [], JSON.stringify([args, sources]));

  assert.match(await inspected(t, ['preflight', '--profile', profile], catalogue), /PRESET_MODE_REPLACED_BY_PROFILE/);
  assert.doesNotMatch(await inspected(t, ['preflight', '--json'], catalogue), /PRESET_MODE_REPLACED_BY_PROFILE/);
});

test('a runtime keeps the findings of its configuration files among its diagnostics', async (t) => {
  const finding = { code: 'SETTING_WITHOUT_EFFECT', severity: 'info', message: 'mirage.project.yml states a value.' };
  const fixture = createFixture();
  t.after(() => fixture.cleanup());
  for (const kind of [{ sourceDir: fixture.dir }, { runtime: { kind: 'dataverse-api' }, dataverse: { port: 0 } }]) {
    const sim = await createSimulator({ ...kind, watch: false, configurationFindings: [finding] });
    t.after(() => sim.close());
    const { diagnostics } = await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json();
    assert.equal(diagnostics.filter(({ code }) => code === finding.code).length, 1, JSON.stringify(kind));
  }
});

test('a value that the site and its project file both state is reported for neither', async (t) => {
  // For most settings the project wins, for confinePortalPages the site: without the winner the other value applies.
  const cases = [
    [{ confinePortalPages: false }, { confinePortalPages: true }],
    [
      { presetMode: 'bootstrap', startupTimeout: 300000 },
      { presetMode: 'always', startupTimeout: 120000 },
    ],
  ];
  for (const [mirage, settings] of cases) {
    const root = await folderOf(t, {
      'paqvilo.config.yml': site({ project: 'contoso.yml', ...mirage, sourceMaps: true }),
      'contoso.yml': YAML.stringify({ version: 2, runtime: { kind: 'dataverse-api' }, ...settings, watch: true }),
    });
    const catalogue = loadCatalogue({ config: path.join(root, 'paqvilo.config.yml') }, {});
    const project = await loadProjectConfig(path.join(root, 'contoso.yml'), { checkSources: false });
    const alone = { 'paqvilo.config.yml': ['sites.contoso.mirage.sourceMaps'] };
    assert.deepEqual(named(await settingsWithoutEffect({ catalogue })), alone, 'the site names its project file');
    assert.deepEqual(named(await settingsWithoutEffect({ catalogue, project })), {
      ...alone,
      'contoso.yml': ['watch'],
    });
  }
});

test('a project file selected alone knows the site that names it', async (t) => {
  const fixture = createFixture();
  t.after(() => fixture.cleanup());
  const source = JSON.stringify(fixture.dir);
  const trace = { trace: { level: 'summary' } };
  const root = await folderOf(t, {
    'paqvilo.config.yml': site({ project: 'app.yml', ...trace }).replace('source: portal', `source: ${source}`),
    'app.yml': `version: 2\nportals:\n  - { id: contoso, source: ${source} }\ntrace: { level: full }\nwatch: true\n`,
  });
  const elsewhere = await folderOf(t, {});
  for (const command of ['inspect', 'preflight'])
    for (const cwd of [root, elsewhere]) {
      let text = '';
      const stdout = { write: (chunk) => (text += chunk) };
      const io = { stdout, stderr: { write: () => {} }, cwd };
      await runMirageCommand([command, '--project', path.join(root, 'app.yml'), '--json'], io);
      const found = JSON.parse(text).diagnostics.filter(({ code }) => code === 'SETTING_WITHOUT_EFFECT');
      // The level is stated by both files, so the project's line decides; watch is the default and nobody else states it.
      assert.deepEqual(
        named(found),
        { 'app.yml': ['watch'] },
        `${command} in ${cwd === root ? 'the folder' : 'another'}`,
      );
    }
});

test('a merge key without an effect has the name that the file shows', async (t) => {
  const { findings } = await catalogueSettings(
    t,
    `defaults:
  mirage: &shared { logs: { retain: 50 } }
sites:
  contoso:
    source: portal
    environments: { dev: https://contoso.example }
    mirage:
      <<: *shared
      startupTimeout: 130000
`,
  );
  assert.deepEqual(named(findings), { 'paqvilo.config.yml': ['sites.contoso.mirage.<<'] });
});
