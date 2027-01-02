// @test-kind contract: the settings that declare a platform fact, their precedence and their report are Paqvilo's own; what each model does is covered by the tests of that model
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from '../../lense/config.mjs';
import { mirageReadiness } from '../../lense/mirage-readiness.mjs';
import { siteFactsNote } from '../../lense/setup/quick.mjs';
import { platformFactsText } from '../admin/observed-text.mjs';
import { createSimulator } from '../server.mjs';
import { runtimeIdentity, runtimeOptions } from '../lib/config-keys.mjs';
import { importPortal } from '../lib/importer.mjs';
import { contentStylesheetFiles } from '../lib/page-stylesheets.mjs';
import { configuredFacts } from '../lib/platform-facts.mjs';
import { platformFactsReport } from '../lib/portal-facts.mjs';
import { applyPortalOverrides, bindPortalEnvironment } from '../lib/portal-overrides.mjs';
import { preflight } from '../lib/preflight.mjs';
import { portalAuthorizationModel } from '../lib/portal-authorization.mjs';
import { bootstrapProject, loadProjectConfig } from '../lib/project-config.mjs';
import { applyObserved, observedFindings } from '../lib/observed-export-findings.mjs';
import { additionalPortalOptions, portalEntryOptions } from '../lib/shared-organization.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { withoutToolkitEnvironment } from '../../test/fixture.mjs';

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const run = promisify(execFile);
const FACTS = ['dataModel', 'authorizationModel', 'bootstrapVersion'];
const factsOf = (report) => FACTS.map((name) => `${report[name].value} (${report[name].source})`);

/** Two invented exports that record no fact. `extra` adds lines to the site record, `settings` writes site settings. */
async function workspace(t) {
  withoutToolkitEnvironment(t);
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pp-platform-facts-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const site = async (name, digit, { extra = '', settings = {} } = {}) => {
    const folder = path.join(dir, name);
    await fs.mkdir(path.join(folder, 'web-pages'), { recursive: true });
    await fs.writeFile(
      path.join(folder, 'website.yml'),
      `adx_websiteid: a${digit}000000-0000-4000-8000-000000000001\nadx_name: Invented ${name}\n${extra}`,
    );
    await fs.writeFile(
      path.join(folder, 'web-pages', 'Home.webpage.yml'),
      `adx_webpageid: b${digit}000000-0000-4000-8000-000000000001\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\n`,
    );
    if (Object.keys(settings).length)
      await fs.writeFile(
        path.join(folder, 'sitesetting.yml'),
        Object.entries(settings)
          .map(
            ([key, value], index) =>
              `- adx_sitesettingid: c${digit}000000-0000-4000-8000-00000000000${index}\n  adx_name: ${key}\n  adx_value: "${value}"\n`,
          )
          .join(''),
      );
    return folder;
  };
  return { dir, site };
}

test('a bound Bootstrap setting is unknown until it is read, and a later preview edit has its own source', async (t) => {
  const { dir, site } = await workspace(t);
  const key = 'site/bootstrapv5enabled';
  const observed = { pageControlListMobileView: 'fold', bootstrapStylesheet: 'platform' };
  const sourceDir = await site('bound', 1, { settings: { [key]: 'true' } });
  await fs.appendFile(path.join(sourceDir, 'sitesetting.yml'), '  adx_source: 1\n  adx_envvar_schema: x_bootstrap\n');
  const source = await importPortal(sourceDir, { bootstrapVersion: 5 });
  const report = await preflight({ sourceDir, bootstrapVersion: 5, observed });
  const facts = report.sources.portal.platformFacts;
  const unknown = { value: null, source: 'environment variable' };
  assert.deepEqual(source.platformFacts.bootstrapVersion, unknown);
  assert.equal(facts.bootstrapVersion.value, null);
  assert.equal(facts.bootstrapVersion.source, unknown.source);
  const inspected = await run(process.execPath, [CLI, 'inspect', '--source', sourceDir, '--json'], { cwd: dir });
  assert.deepEqual(JSON.parse(inspected.stdout).platformFacts.bootstrapVersion, facts.bootstrapVersion);
  assert.match(platformFactsText(facts), /bootstrapVersion unknown \(environment variable\)/);
  assert.match(siteFactsNote(String, { facts }), /Bootstrap version: unknown \(environment variable\)/);
  assert.deepEqual(
    report.diagnostics.filter(({ code }) => code.startsWith('OBSERVED_VALUE_')),
    [],
  );

  const bind = (defaultvalue) =>
    bindPortalEnvironment(source, {
      tables: { environmentvariabledefinition: [{ schemaname: 'x_bootstrap', defaultvalue }] },
    });
  const version = (portal) => factsOf(platformFactsReport(portal)).at(-1);
  const classic = await bind('false');
  assert.equal(version(classic), '3 (environment variable)');
  assert.deepEqual(observedFindings(classic, { pageControlListMobileView: 'fold' }), []);
  const modern = await bind('true');
  assert.equal(version(modern), '5 (environment variable)');
  const [unused] = observedFindings(modern, { pageControlListMobileView: 'fold' });
  assert.equal(unused.code, 'OBSERVED_VALUE_NOT_USED');
  assert.match(unused.message, /environment variable/);
  assert.equal(version(applyPortalOverrides(classic, { settings: { [key]: 'true' } })), '5 (local state)');
  assert.equal(version(await bindPortalEnvironment(source, {})), '3 (default)');
  const withheld = await bindPortalEnvironment(source, {
    tables: { environmentvariabledefinition: [{ schemaname: 'x_bootstrap', type: 100000005 }] },
  });
  assert.deepEqual(withheld.platformFacts.bootstrapVersion, unknown);
  assert.deepEqual(observedFindings(withheld, observed), []);
  assert.deepEqual(source.platformFacts.bootstrapVersion, unknown);
});

test('a declared fact completes an export that records none, and nothing changes without one', async (t) => {
  const { site } = await workspace(t);
  const source = await site('plain', 1);
  const plain = await importPortal(source);
  assert.deepEqual(factsOf(platformFactsReport(plain)), ['standard (default)', 'standard (default)', '3 (default)']);
  assert.equal(Object.hasOwn(plain.settings, 'Site/BootstrapV5Enabled'), false);
  assert.equal(plain.website.enhancedauthorization, undefined);

  const declared = await importPortal(source, {
    dataModel: 'enhanced',
    authorizationModel: 'enhanced',
    bootstrapVersion: 5,
  });
  assert.deepEqual(factsOf(platformFactsReport(declared)), [
    'enhanced (configured)',
    'enhanced (configured)',
    '5 (configured)',
  ]);
  assert.equal(portalAuthorizationModel(declared.website).model, 'enhanced');
  assert.equal(declared.settings['Site/BootstrapV5Enabled'], 'true');

  // The values of a site without a declaration are what these declarations say, so only the source differs.
  const same = await importPortal(source, { authorizationModel: 'standard', bootstrapVersion: 3 });
  assert.deepEqual([same.website, same.settings], [plain.website, plain.settings]);
  assert.deepEqual(factsOf(platformFactsReport(same)).slice(1), ['standard (configured)', '3 (configured)']);
  await assert.rejects(importPortal(source, { bootstrapVersion: 4 }), /bootstrapVersion must be 3 or 5/);
  await assert.rejects(importPortal(source, { authorizationModel: 'x' }), /authorizationModel must be standard or enh/);
});

test('what the export records wins, with one finding for each declaration it contradicts', async (t) => {
  const { site } = await workspace(t);
  const source = await site('recorded', 2, {
    extra: 'adx_enhancedauthorization: 0\n',
    settings: { 'site/bootstrapv5enabled': 'True' },
  });
  const conflicting = await importPortal(source, { authorizationModel: 'enhanced', bootstrapVersion: 3 });
  assert.deepEqual(factsOf(platformFactsReport(conflicting)).slice(1), ['standard (export)', '5 (export)']);
  assert.deepEqual(
    conflicting.diagnostics
      .filter(({ code }) => code.endsWith('_OVERRIDE_IGNORED'))
      .map(({ code, severity, requested, recorded }) => [code, severity, requested, recorded]),
    [
      ['AUTHORIZATION_MODEL_OVERRIDE_IGNORED', 'warning', 'enhanced', 'standard'],
      ['BOOTSTRAP_VERSION_OVERRIDE_IGNORED', 'warning', 3, 5],
    ],
  );
  const agreeing = await importPortal(source, { authorizationModel: 'standard', bootstrapVersion: 5 });
  assert.deepEqual(
    agreeing.diagnostics.filter(({ code }) => code.endsWith('_OVERRIDE_IGNORED')),
    [],
  );
});

// @test-kind contract: a declaration completes an export that has the column or setting without a value, whatever its spelling
test('a declared fact is applied when the export has the field without a value', async (t) => {
  const { dir, site } = await workspace(t);
  const declared = { authorizationModel: 'enhanced', bootstrapVersion: 5 };
  const inForce = (portal) => [
    ...factsOf(platformFactsReport(portal)).slice(1),
    portalAuthorizationModel(portal.website).model,
    portal.diagnostics.filter(({ code }) => code.endsWith('_OVERRIDE_IGNORED')).length,
  ];
  const applied = ['enhanced (configured)', '5 (configured)', 'enhanced', 0];
  const blanks = ['', '""', '"  "', 'null'];
  for (const [index, blank] of blanks.entries()) {
    const name = `blank-${index}`;
    const source = await site(name, 1, {
      extra: `adx_enhancedauthorization: ${blank}\n`,
      settings: { 'site/bootstrapv5enabled': '', 'Site/BootstrapV5Enabled': '' },
    });
    assert.deepEqual(inForce(await importPortal(source, declared)), applied, `adx_ ${blank}`);
    // Both keys in one record: the reader takes the adx_ column when it has any value, also a blank one.
    await fs.appendFile(path.join(dir, name, 'website.yml'), 'mspp_enhancedauthorization: ""\n');
    assert.deepEqual(inForce(await importPortal(source, declared)), applied, `adx_ ${blank} and mspp_`);
    const plain = await importPortal(source);
    assert.deepEqual(inForce(plain), ['standard (default)', '3 (default)', 'standard', 0], blank);
  }
  for (const prefix of ['mspp_', '']) {
    const source = await site(`other-${prefix || 'bare'}`, 1, {
      extra: `${prefix}enhancedauthorization: ""\n`,
    });
    assert.deepEqual(inForce(await importPortal(source, declared)), applied, `${prefix}enhancedauthorization`);
  }
});

test('the command line, then the portal, then the catalogue site declares a fact; a set declaration is part of the runtime identity', () => {
  const catalogue = { authorizationModel: 'enhanced', bootstrapVersion: 5, dataModel: null };
  assert.deepEqual(configuredFacts({ catalogue }), { authorizationModel: 'enhanced', bootstrapVersion: 5 });
  assert.deepEqual(configuredFacts({ catalogue, portal: { bootstrapVersion: 3 } }), {
    authorizationModel: 'enhanced',
    bootstrapVersion: 3,
  });
  assert.deepEqual(
    configuredFacts({ catalogue, portal: { bootstrapVersion: 3 }, args: { 'bootstrap-version': '5' } })
      .bootstrapVersion,
    5,
  );
  const options = runtimeOptions({ catalogue, portal: { bootstrapVersion: 3 } });
  assert.deepEqual([options.authorizationModel, options.bootstrapVersion], ['enhanced', 3]);
  assert.deepEqual(runtimeIdentity(runtimeOptions({ catalogue: {} })).platformFacts, {});
  assert.notDeepEqual(runtimeIdentity(options), runtimeIdentity({ ...options, bootstrapVersion: 5 }));
});

test('an explicit observed setting beats what the declared fact selects', async (t) => {
  const { site } = await workspace(t);
  const portal = await importPortal(await site('styled', 3), { bootstrapVersion: 5 });
  portal.webFiles = [
    {
      url: '/bootstrap.min.css',
      name: 'bootstrap.min.css',
      metadata: { adx_partialurl: 'bootstrap.min.css', adx_parentpageid: portal.pages[0].id },
    },
  ];
  const linked = (observed) =>
    contentStylesheetFiles(applyObserved(portal, observed), portal.pages[0]).bootstrapFile?.url ?? null;
  assert.equal(linked(undefined), '/bootstrap.min.css');
  assert.equal(linked({ bootstrapStylesheet: 'platform' }), null);
  assert.equal(linked({ bootstrapStylesheet: 'web-file' }), '/bootstrap.min.css');
});

test('two catalogue portals of one runtime each follow their own facts', async (t) => {
  const { dir, site } = await workspace(t);
  await site('classic', 4);
  await site('modern', 5);
  const entry = (name, mirage) => ({
    source: `./${name}`,
    mirage,
    environments: { dev: `https://${name}.example.invalid` },
  });
  const config = path.join(dir, 'paqvilo.config.json');
  await fs.writeFile(
    config,
    JSON.stringify({
      organizations: { workshop: { portals: ['classic', 'modern'] } },
      sites: {
        classic: entry('classic', { dataModel: 'standard', bootstrapVersion: 3 }),
        modern: entry('modern', { dataModel: 'enhanced', authorizationModel: 'enhanced', bootstrapVersion: 5 }),
      },
    }),
  );
  const cfg = await loadConfig({ config, site: 'classic', portals: 'selected' }, {});
  const [modern] = await additionalPortalOptions(cfg, {}, dir);
  const app = await createSimulator({
    ...runtimeOptions({ catalogue: cfg.mirageConfig }),
    sourceDir: cfg.sourceDir,
    additionalPortals: [portalEntryOptions(modern)],
    watch: false,
    port: 0,
  });
  ownedFixture(t).add(() => app.close());
  const observedOn = async (portal) => {
    const { status } = await (await fetch(`${portal.url}/_sim/api/state?summary=1`)).json();
    const page = await (await fetch(`${portal.url}/`)).text();
    return [...factsOf(status.bootstrap.platformFacts), /\/bootstrapv5\//i.test(page)];
  };
  assert.deepEqual(await observedOn(app), ['standard (configured)', 'standard (default)', '3 (configured)', false]);
  assert.deepEqual(await observedOn(app.additionalPortals[0]), [
    'enhanced (configured)',
    'enhanced (configured)',
    '5 (configured)',
    true,
  ]);

  // Every report names the facts, and the source of each.
  const json = async (...args) =>
    JSON.parse((await run(process.execPath, [CLI, ...args, '--json'], { cwd: dir })).stdout);
  const inspected = await json('inspect', '--config', config, '--site', 'modern');
  assert.deepEqual(factsOf(inspected.platformFacts), Array(2).fill('enhanced (configured)').concat('5 (configured)'));
  assert.ok(inspected.platformFacts.authorizationModel.decides.length);
  const preflight = await json('preflight', '--config', config, '--site', 'classic');
  assert.deepEqual(factsOf(preflight.sources.portal.platformFacts), [
    'standard (configured)',
    'standard (default)',
    '3 (configured)',
  ]);
  const printed = await run(process.execPath, [CLI, 'preflight', '--config', config, '--site', 'classic'], {
    cwd: dir,
  });
  assert.match(
    printed.stdout,
    /^Platform facts: dataModel standard \(configured; selects webFileLastModified content; webFileMimeCharset utf8\), .*bootstrapVersion 3 \(configured\); inferred: searchPage keyword$/m,
  );
  const readiness = await mirageReadiness(await loadConfig({ config, site: 'modern', portals: 'selected' }, {}), {
    dependencies: { projects: [{ name: 'mirage', ready: true }] },
    stateRoot: path.join(dir, 'state'),
  });
  assert.deepEqual(factsOf(readiness.platformFacts), factsOf(inspected.platformFacts));
});

test('a project file declares the facts of each portal, and refuses the command-line options', async (t) => {
  const { dir, site } = await workspace(t);
  await site('one', 6);
  await site('two', 7);
  const file = path.join(dir, 'mirage.project.yml');
  const write = (value) =>
    fs.writeFile(
      file,
      `version: 1\ndefaultPortal: one\nportals:\n  - { id: one, path: ./one }\n  - { id: two, path: ./two, bootstrapVersion: ${value}, authorizationModel: enhanced }\nsolutions: []\n`,
    );
  await write(5);
  const { portals } = await bootstrapProject(await loadProjectConfig(file));
  assert.deepEqual(
    portals.map(({ portal }) => factsOf(platformFactsReport(portal)).slice(1)),
    [
      ['standard (default)', '3 (default)'],
      ['enhanced (configured)', '5 (configured)'],
    ],
  );
  await assert.rejects(
    run(process.execPath, [CLI, 'inspect', '--project', file, '--bootstrap-version', '5', '--json'], { cwd: dir }),
    ({ stdout }) => /--bootstrap-version is supplied by the project configuration/.test(stdout),
  );
  await write(4);
  await assert.rejects(loadProjectConfig(file), /portals\[1\]\.bootstrapVersion must be 3 or 5/);
});

test('inspect, doctor and the runtime use the same facts for a site that links a project', async (t) => {
  const { dir, site } = await workspace(t);
  await site('portal', 7);
  const config = path.join(dir, 'paqvilo.config.yml');
  const paqvilo = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
  const values = { dataModel: 'enhanced', authorizationModel: 'enhanced', bootstrapVersion: 5 };
  const others = { dataModel: 'standard', authorizationModel: 'standard', bootstrapVersion: 3 };
  const cli = (...args) =>
    run(process.execPath, [paqvilo, 'mirage', ...args, '--config', config, '--site', 'contoso', '--json'], {
      cwd: dir,
    }).then(({ stdout }) => JSON.parse(stdout));
  const reports = async (siteFacts, portalFacts) => {
    await fs.writeFile(
      path.join(dir, 'project.yml'),
      JSON.stringify({
        version: 1,
        portals: [{ id: 'main', source: 'portal', ...portalFacts }],
        defaultPortal: 'main',
      }),
    );
    const mirage = { project: 'project.yml', port: 0, ...siteFacts };
    await fs.writeFile(
      config,
      JSON.stringify({
        sites: { contoso: { source: 'portal', environments: { local: 'http://127.0.0.1:8787' }, mirage } },
      }),
    );
    const inspected = await cli('inspect');
    const doctor = await mirageReadiness(await loadConfig({ config, site: 'contoso' }, {}), {
      dependencies: { projects: [{ name: 'mirage', ready: true }] },
      stateRoot: path.join(dir, 'state'),
    });
    const simulator = await createSimulator({ config, site: 'contoso', port: 0, watch: false });
    ownedFixture(t).add(() => simulator.close());
    const { status } = await (await fetch(`${simulator.url}/_sim/api/state?summary=1`)).json();
    return { inspected, doctor, runtime: status.bootstrap.platformFacts };
  };
  const undeclared = ({ inspected, doctor }) => [
    JSON.stringify(inspected).includes('DATA_MODEL_NOT_DECLARED'),
    JSON.stringify(doctor).includes('DATA_MODEL_NOT_DECLARED'),
  ];
  const contradictions = ({ doctor }) => doctor.warnings.filter((warning) => /, which applies;/.test(warning));
  for (const name of FACTS) {
    for (const [layer, siteFacts, portalFacts, expected] of [
      ['site', { [name]: values[name] }, {}, values[name]],
      ['portal', {}, { [name]: values[name] }, values[name]],
      ['both', { [name]: others[name] }, { [name]: values[name] }, values[name]],
    ]) {
      const found = await reports(siteFacts, portalFacts);
      const label = `${name} in ${layer}`;
      const runtime = factsOf(found.runtime);
      assert.ok(runtime.includes(`${expected} (configured)`), label);
      assert.deepEqual(factsOf(found.inspected.portals[0].platformFacts), runtime, `inspect: ${label}`);
      assert.deepEqual(factsOf(found.doctor.platformFacts), runtime, `doctor: ${label}`);
      assert.equal(contradictions(found).length, layer === 'both' ? 1 : 0, label);
      const isUndeclared = name !== 'dataModel';
      assert.deepEqual(undeclared(found), [isUndeclared, isUndeclared], label);
    }
  }
});
