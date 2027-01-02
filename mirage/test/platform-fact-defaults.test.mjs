// @test-kind observation: web file answers recorded on two hosted sites with the Standard data model (2026-12-31: 17 files, each with Last-Modified and a UTF-8 charset, 9 of them images or binary files) and on six with the Enhanced one (498 answers without Last-Modified; 22 stylesheets with a charset, 75 other files without)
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
import { platformFactsText } from '../admin/observed-text.mjs';
import { createSimulator } from '../server.mjs';
import { OBSERVED_CHOICES } from '../lib/observed-choices.mjs';
import { observedRedundancies, portalObserved } from '../lib/observed-settings.mjs';
import { runtimeOptions } from '../lib/config-keys.mjs';
import { importPortal } from '../lib/importer.mjs';
import { PLATFORM_FACTS } from '../lib/platform-facts.mjs';
import { additionalPortalOptions, portalEntryOptions } from '../lib/shared-organization.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { withoutToolkitEnvironment } from '../../test/fixture.mjs';

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const run = promisify(execFile);
const FILES = { 'theme.css': 'text/css', 'photo.png': 'image/png', 'data.bin': 'application/octet-stream' };
const STANDARD = { webFileLastModified: 'content', webFileMimeCharset: 'utf8' };
const ENHANCED = { webFileLastModified: 'none', webFileMimeCharset: 'source' };
const BOTH = Object.fromEntries(
  Object.keys(STANDARD).map((setting) => [setting, { standard: STANDARD[setting], enhanced: ENHANCED[setting] }]),
);

/** Exports as `pac pages download` writes them for either data model, and a catalogue over them. */
async function workspace(t, mirage) {
  withoutToolkitEnvironment(t);
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pp-fact-defaults-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [digit, name] of Object.keys(mirage).entries()) {
    const id = (row) => `${row}${digit}aaaaaa-0000-4000-8000-000000000001`;
    const files = {
      'website.yml': `adx_websiteid: ${id('a')}\nadx_name: Invented ${name}\n`,
      'web-pages/home/Home.webpage.yml': `adx_webpageid: ${id('b')}\nadx_name: Home\nadx_partialurl: /\n`,
    };
    for (const [index, [file, type]] of Object.entries(FILES).entries()) {
      files[`web-files/${file}`] = `content of ${file}`;
      files[`web-files/${file}.webfile.yml`] =
        `adx_webfileid: ${id(`${index}`)}\nadx_name: ${file}\nadx_partialurl: ${file}\nadx_parentpageid: ${id('b')}\nfilename: ${file}\nmimetype: ${type}\n`;
    }
    for (const [file, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, name, file)), { recursive: true });
      await fs.writeFile(path.join(dir, name, file), body);
    }
  }
  const config = path.join(dir, 'paqvilo.config.json');
  const site = ([name, settings]) => [
    name,
    { source: `./${name}`, mirage: settings, environments: { dev: `https://${name}.example.invalid` } },
  ];
  await fs.writeFile(
    config,
    JSON.stringify({
      organizations: { workshop: { portals: Object.keys(mirage) } },
      sites: Object.fromEntries(Object.entries(mirage).map(site)),
    }),
  );
  return { dir, config, load: (name) => loadConfig({ config, site: name, portals: 'selected' }, {}) };
}

/** One runtime that serves the first site of the catalogue and the others beside it. */
async function serve(t, { dir, load }, first) {
  const cfg = await load(first);
  const others = await additionalPortalOptions(cfg, {}, dir);
  const app = await createSimulator({
    ...runtimeOptions({ catalogue: cfg.mirageConfig }),
    sourceDir: cfg.sourceDir,
    additionalPortals: others.map(portalEntryOptions),
    watch: false,
    port: 0,
  });
  ownedFixture(t).add(() => app.close());
  return app;
}

/** What the web files of a portal answer: the content types, and whether each has a date. */
async function webFiles(portal) {
  const answers = await Promise.all(Object.keys(FILES).map((name) => fetch(`${portal.url}/${name}`)));
  for (const answer of answers) {
    assert.equal(answer.status, 200);
    await answer.arrayBuffer();
  }
  const dates = new Set(answers.map((answer) => answer.headers.get('last-modified') !== null));
  assert.equal(dates.size, 1, 'every file of a site answers alike');
  return { types: answers.map((answer) => answer.headers.get('content-type')), dated: dates.has(true) };
}
const EVERY_TYPE = {
  types: ['text/css; charset=utf-8', 'image/png; charset=utf-8', 'application/octet-stream; charset=utf-8'],
  dated: true,
};
const STYLESHEET_ONLY = { types: ['text/css; charset=utf-8', 'image/png', 'application/octet-stream'], dated: false };

const statusOf = async (portal) =>
  (await (await fetch(`${portal.url}/_sim/api/state?summary=1`)).json()).status.bootstrap.platformFacts;
const selected = (facts) =>
  Object.fromEntries(Object.entries(facts.dataModel.selects).map(([setting, row]) => [setting, row.value]));
const replaced = (facts) =>
  Object.fromEntries(Object.entries(facts.dataModel.selects).map(([setting, row]) => [setting, row.observed]));

test('three portals of one runtime answer by their own declaration; an undeclared one keeps the general defaults', async (t) => {
  const project = await workspace(t, {
    classic: { dataModel: 'standard' },
    modern: { dataModel: 'enhanced' },
    undeclared: {},
  });
  const app = await serve(t, project, 'classic');
  const [modern, undeclared] = app.additionalPortals;
  assert.deepEqual(await webFiles(app), EVERY_TYPE);
  assert.deepEqual(await webFiles(modern), STYLESHEET_ONLY);
  assert.deepEqual(await webFiles(undeclared), STYLESHEET_ONLY);
  assert.deepEqual(selected(await statusOf(app)), STANDARD);
  assert.deepEqual(selected(await statusOf(modern)), ENHANCED);
  const facts = await statusOf(undeclared);
  assert.deepEqual(
    [facts.dataModel.value, facts.dataModel.source, facts.dataModel.selects],
    ['standard', 'default', {}],
  );
  assert.match(platformFactsText(facts), /^dataModel standard \(default\), /);
});

// @test-kind contract: only a declaration changes the answers of an export that does not record its data model
test('one export answers by what the project declares about it', async (t) => {
  const { dir } = await workspace(t, { site: {} });
  for (const [dataModel, expected, conditional] of [
    [undefined, STYLESHEET_ONLY, 304],
    ['standard', EVERY_TYPE, 200],
    ['enhanced', STYLESHEET_ONLY, 304],
  ]) {
    const app = await createSimulator({ sourceDir: path.join(dir, 'site'), dataModel, watch: false, port: 0 });
    ownedFixture(t).add(() => app.close());
    assert.deepEqual(await webFiles(app), expected, String(dataModel));
    // A quoted ETag matches only by the general and Enhanced rules.
    const { headers } = await fetch(`${app.url}/photo.png`, { method: 'HEAD' });
    const quoted = { headers: { 'if-none-match': `"${headers.get('etag')}"` } };
    assert.equal((await fetch(`${app.url}/photo.png`, quoted)).status, conditional, String(dataModel));
  }
});

// @test-kind contract: an explicit observed value wins over the default that a fact selects, and every report says so
test('an explicit observed value replaces the selected default in each direction', async (t) => {
  const project = await workspace(t, {
    classic: { dataModel: 'standard', observed: ENHANCED },
    modern: { dataModel: 'enhanced', observed: STANDARD },
  });
  const app = await serve(t, project, 'classic');
  const [modern] = app.additionalPortals;
  assert.deepEqual(await webFiles(app), STYLESHEET_ONLY);
  assert.deepEqual(await webFiles(modern), EVERY_TYPE);

  const { config, dir, load } = project;
  const json = async (...args) =>
    JSON.parse((await run(process.execPath, [CLI, ...args, '--config', config, '--json'], { cwd: dir })).stdout);
  const readiness = await mirageReadiness(await load('classic'), {
    dependencies: { projects: [{ name: 'mirage', ready: true }] },
    stateRoot: path.join(dir, 'state'),
  });
  const inspected = await json('inspect', '--site', 'classic');
  const preflight = await json('preflight', '--site', 'classic');
  const reports = {
    'Runtime state': await statusOf(app),
    doctor: readiness.platformFacts,
    inspect: inspected.platformFacts,
    preflight: preflight.sources.portal.platformFacts,
  };
  for (const [name, facts] of Object.entries(reports)) {
    assert.deepEqual(selected(facts), STANDARD, name);
    assert.deepEqual(replaced(facts), ENHANCED, name);
    assert.match(
      platformFactsText(facts),
      /^dataModel standard \(configured; selects webFileLastModified content, replaced by observed none; webFileMimeCharset utf8, replaced by observed source\), /,
    );
  }
});

// @test-kind contract: which explicit values OBSERVED_VALUE_REDUNDANT names follows the default of the portal, not one fixed default
test('an explicit value that equals the default of the data model is reported as redundant', async (t) => {
  const codes = (dataModel, observed, source = 'configured') =>
    observedRedundancies(observed, {
      dataModel,
      settings: {},
      platformFacts: { dataModel: { value: dataModel, source } },
    }).map(({ code, setting }) => [code, setting]);
  const redundant = (observed) => Object.keys(observed).map((setting) => ['OBSERVED_VALUE_REDUNDANT', setting]);
  assert.deepEqual(codes('standard', STANDARD), redundant(STANDARD));
  assert.deepEqual(codes('enhanced', ENHANCED), redundant(ENHANCED));
  assert.deepEqual(codes('standard', ENHANCED), []);
  assert.deepEqual(codes('enhanced', STANDARD), []);
  // With an undeclared model the general defaults are in force, and no recorded answer is known to be that of the site.
  assert.deepEqual(codes('standard', ENHANCED, 'default'), redundant(ENHANCED));
  assert.deepEqual(codes('standard', STANDARD, 'default'), []);
  // Without a portal there is no data model to compare with.
  assert.deepEqual([...observedRedundancies(STANDARD), ...observedRedundancies(ENHANCED)], []);

  const { config, dir } = await workspace(t, { classic: { dataModel: 'standard', observed: STANDARD } });
  for (const command of ['inspect', 'preflight']) {
    const { stdout } = await run(process.execPath, [CLI, command, '--config', config, '--site', 'classic', '--json'], {
      cwd: dir,
    });
    const named = JSON.parse(stdout).diagnostics.filter(({ code }) => code === 'OBSERVED_VALUE_REDUNDANT');
    assert.deepEqual(named.map(({ setting }) => setting).sort(), Object.keys(STANDARD), command);
  }
});

// @test-kind contract: an undeclared data model is reported once by the commands that check a project, never by a running site
test('the checks name an undeclared data model and the defaults that wait for it; a declaration ends the finding', async (t) => {
  const CODE = 'DATA_MODEL_NOT_DECLARED';
  const project = await workspace(t, {
    undeclared: {},
    declared: { dataModel: 'standard' },
    partly: { observed: { webFileMimeCharset: 'source' } },
    replaced: { observed: ENHANCED },
  });
  const { config, dir, load } = project;
  const findings = async (command, site) => {
    const { stdout } = await run(process.execPath, [CLI, command, '--config', config, '--site', site, '--json'], {
      cwd: dir,
    });
    return JSON.parse(stdout).diagnostics.filter(({ code }) => code === CODE);
  };
  const doctor = async (site) => {
    const { findings: found } = await mirageReadiness(await load(site), {
      dependencies: { projects: [{ name: 'mirage', ready: true }] },
      stateRoot: path.join(dir, 'state'),
    });
    return found.filter(({ code }) => code === CODE);
  };
  for (const check of [(site) => findings('inspect', site), (site) => findings('preflight', site), doctor]) {
    const [finding, ...rest] = await check('undeclared');
    assert.deepEqual([finding.severity, finding.dataModel, finding.settings, rest], ['info', 'standard', BOTH, []]);
    assert.match(finding.message, /reads the tables of the export as the standard data model/);
    assert.match(
      finding.message,
      /not applied until you declare it: webFileLastModified \(standard "content", enhanced "none"\)/,
    );
    assert.match(finding.message, /"dataModel: standard" or "dataModel: enhanced".*Data Model under Site Details/);
    assert.deepEqual(await check('declared'), []);
    assert.deepEqual((await check('partly'))[0].settings, { webFileLastModified: BOTH.webFileLastModified });
    assert.deepEqual(await check('replaced'), []);
  }
  const printed = await run(process.execPath, [CLI, 'preflight', '--config', config, '--site', 'undeclared'], {
    cwd: dir,
  });
  assert.equal(printed.stdout.match(new RegExp(CODE, 'g')).length, 1);

  const app = await serve(t, project, 'undeclared');
  const listed = await fetch(`${app.url}/_sim/api/diagnostics`, { headers: { 'x-sim-csrf': app.csrf } });
  assert.equal(listed.status, 200);
  assert.doesNotMatch(await listed.text(), new RegExp(CODE));
});

// @test-kind tooling: the guide shows the table of the code, and the code selects only values that the setting accepts
test('the guide has one row for each default that a fact selects', async () => {
  const guide = await fs.readFile(new URL('../../docs/configuration.md', import.meta.url), 'utf8');
  const section = guide.split('### What the platform facts select')[1].split('\n### ')[0];
  const rows = [...section.matchAll(/^\| `(\w+)`\s*\| `(\w+)`\s*\| `(\w+)`\s*\| `(\w+)`\s*\| (.*?)\s*\|$/gm)].map(
    (row) => row.slice(1),
  );
  const { selects } = PLATFORM_FACTS.dataModel;
  assert.deepEqual(
    rows,
    Object.entries(selects).map(([setting, row]) => [setting, row.general, row.standard, row.enhanced, row.evidence]),
  );
  for (const [fact, { selects: table = {}, values }] of Object.entries(PLATFORM_FACTS))
    for (const [setting, row] of Object.entries(table)) {
      assert.deepEqual(
        Object.keys(row).sort(),
        [...values.map(String), 'evidence', 'general'].sort(),
        `${fact} ${setting}`,
      );
      for (const value of ['general', ...values])
        assert.ok(OBSERVED_CHOICES[setting].includes(row[value]), `${setting} ${value}`);
    }
});

// @test-kind contract: a portal that the export states as enhanced needs no declaration
test('an export that records its data model selects without a declaration', async (t) => {
  const { dir } = await workspace(t, { recorded: {} });
  const file = path.join(dir, 'recorded', 'website.yml');
  await fs.writeFile(file, 'mspp_websiteid: site\nmspp_name: Invented\n');
  const portal = await importPortal(path.join(dir, 'recorded'));
  assert.equal(portal.platformFacts.dataModel.source, 'export');
  assert.deepEqual(
    Object.keys(ENHANCED).map((setting) => portalObserved(portal, setting)),
    Object.values(ENHANCED),
  );
});
