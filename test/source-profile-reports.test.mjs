// @test-kind contract+security: offline diagnostics must describe the exact environment's source checkout without changing it or exposing URL queries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { collectDoctor } from '../lense/commands/doctor.mjs';
import list from '../lense/commands/list.mjs';
import { checkProject, inspectProjectPaths } from '../lense/project-check.mjs';
import { readyProject } from '../lense/project-readiness.mjs';
import { resolveCatalogue } from '../lense/resolved-catalogue.mjs';
import { createFixture, withoutToolkitEnvironment } from './fixture.mjs';

function fixture(t, stageBranch = 'stage') {
  withoutToolkitEnvironment(t);
  const fx = createFixture();
  t.after(fx.cleanup);
  const project = fx.file('../catalogue');
  const stage = fx.file('../staging checkout');
  fx.git('branch', '-M', 'production');
  fx.git('worktree', 'add', '-q', '-b', 'stage', stage);
  const solution = path.join(stage, 'Core');
  fs.mkdirSync(path.join(solution, 'Other'), { recursive: true });
  fs.writeFileSync(
    path.join(solution, 'Other', 'Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Core</UniqueName></SolutionManifest></ImportExportXml>',
  );
  fs.mkdirSync(project);
  const config = path.join(project, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    JSON.stringify({
      sourceRoot: fx.dir,
      defaultSite: 'main',
      sites: {
        main: {
          source: '.',
          defaultEnv: 'prod',
          environments: {
            prod: { url: 'https://prod.test/?private=do-not-display', sourceProfile: 'stable', caution: true },
            test: { url: 'https://stage.test/', sourceProfile: 'preview' },
          },
          sourceProfiles: {
            stable: { portal: { branch: 'production' }, solutions: { branch: 'stage' } },
            preview: { portal: { branch: stageBranch }, solutions: { branch: 'stage' } },
          },
          mirage: { solutionRoots: ['Core'], port: 0 },
        },
      },
    }),
  );
  return { config, project, stage, solution, prod: fx.dir };
}

test('list, doctor and project checks agree on dirty per-environment worktrees and independent Solution paths', async (t) => {
  const { config, project, prod, stage, solution } = fixture(t);
  const args = { config, site: 'main', env: 'test' };
  const output = [];
  t.mock.method(console, 'log', (text) => output.push(text));
  assert.equal(await list(null, { ...args, json: true }), 0);
  const json = output.pop();
  assert.doesNotMatch(json, /do-not-display/);
  const report = JSON.parse(json);
  assert.equal(report.inEffect.source, stage);
  assert.equal(report.inEffect.sourceSelection.portal.dirty, true);
  assert.equal(report.sites[0].source, stage);
  assert.deepEqual(report.sites[0].mirage.resolved.solutionRoots, [solution]);
  assert.deepEqual(
    report.sites[0].environments.map((env) => env.sourceSelection.portal.branch),
    ['production', 'stage'],
  );
  const live = (await resolveCatalogue({ ...args, env: 'prod' }, {})).sites[0];
  assert.equal(live.sourceDir, prod);
  assert.deepEqual(live.solutionRoots, [solution]);
  assert.notEqual(live.mirage.stateFile, report.resolved.sites[0].mirage.stateFile);
  const doctor = (await collectDoctor({ config, all: true, mirage: true }, { processEnv: {} })).report;
  assert.equal(doctor.ready, true, JSON.stringify(doctor));
  assert.deepEqual(
    doctor.reports.map((item) => [item.environment, item.source, item.sourceSelection.portal.dirty]),
    [
      ['prod', prod, false],
      ['test', stage, true],
    ],
  );
  assert.deepEqual(checkProject(project, { processEnv: {} }).todo, []);
  const paths = await inspectProjectPaths(project, { processEnv: {} });
  assert.equal(paths.ok, true, JSON.stringify(paths.diagnostics));
  assert.deepEqual(
    paths.sites.map((item) => item.source),
    [prod, stage],
  );
  assert.equal(await list(null, args), 0);
  assert.match(output.join('\n'), /preview.*stage.*dirty/s);
  assert.ok(fs.existsSync(path.join(solution, 'Other', 'Solution.xml')));
});

test('an unavailable branch reports the affected environment and cannot pass a whole-project check', async (t) => {
  const { config, project, prod } = fixture(t, 'not-here');
  const { report } = await collectDoctor({ config, all: true }, { processEnv: {} });
  assert.equal(report.ready, false);
  assert.deepEqual(
    report.reports.map((r) => [r.environment, r.ready]),
    [
      ['prod', true],
      ['test', false],
    ],
  );
  assert.match(report.reports[1].errors[0].message, /not-here/);
  assert.equal(checkProject(project, { processEnv: {} }).ok, false);
  const paths = await inspectProjectPaths(project, { processEnv: {} });
  assert.equal(paths.ok, false);
  assert.equal(paths.diagnostics[0].environment, 'test');
  const output = [];
  t.mock.method(console, 'log', (text) => output.push(text));
  assert.equal(await list(null, { config, site: 'main', env: 'prod', json: true }), 0);
  const listed = JSON.parse(output.pop());
  assert.match(listed.sites[0].environments[1].sourceError, /not-here/);
  assert.equal(await list(null, { config, site: 'main', env: 'test', json: true }), 1);
  const broken = JSON.parse(output.pop());
  assert.equal(broken.inEffect, null);
  assert.equal(broken.sites[0].source, null);
  assert.equal(await list(null, { config, site: 'main', env: 'test', 'source-profile': 'default', json: true }), 0);
  const original = JSON.parse(output.pop());
  assert.equal(original.inEffect.source, prod);
  assert.equal(original.inEffect.sourceSelection, undefined);
  assert.equal(original.resolved.sites[0].sourceDir, prod);
});

// @test-kind contract: a multi-site path report applies launch overrides only to the active site, with or without profiles.
test('one-off source and environment choices stay on the selected site without source profiles', async (t) => {
  withoutToolkitEnvironment(t);
  const fx = createFixture();
  t.after(fx.cleanup);
  const config = fx.file('paqvilo.config.yml');
  fs.writeFileSync(
    config,
    JSON.stringify({
      defaultSite: 'main',
      sourceRoot: '.',
      sites: {
        main: { source: 'shared', environments: { dev: 'https://dev.test', test: 'https://test.test' } },
        other: { source: 'other', environments: { stage: 'https://other.test' } },
      },
    }),
  );
  const args = { config, env: 'test', source: fx.dir };
  const resolved = await resolveCatalogue(args, {});
  assert.deepEqual(
    resolved.sites.map((site) => [site.name, site.sourceDir, site.provenance.sourceDir]),
    [
      ['main', fx.dir, 'command line'],
      ['other', fx.file('other'), 'catalogue'],
    ],
  );
  assert.deepEqual(await resolveCatalogue({ ...args, 'source-profile': 'default' }, {}), resolved);
  const output = [];
  t.mock.method(console, 'log', (text) => output.push(text));
  assert.equal(await list(null, { ...args, json: true }), 0);
  const report = JSON.parse(output.pop());
  assert.equal(report.inEffect.source, fx.dir);
  assert.deepEqual(report.resolved, resolved);

  const env = { PAQVILO_SOURCE: 'personal', PAQVILO_ENV: 'test', PAQVILO_OTHER_SOURCE: 'other-personal' };
  const implicit = await resolveCatalogue({ config }, env);
  assert.deepEqual(
    implicit.sites.map((site) => [site.sourceDir, site.provenance.sourceDir]),
    [
      [fx.file('personal'), 'shell'],
      [fx.file('other-personal'), 'shell'],
    ],
  );
  const explicit = await resolveCatalogue({ config, site: 'main' }, env);
  assert.deepEqual(
    explicit.sites.map((site) => site.sourceDir),
    [fx.file('shared')],
  );
  assert.equal(explicit.sites[0].provenance.sourceDir, 'catalogue');
});

test('a one-off profile targets only the active environment and preserves the defaults of unrelated sites', async (t) => {
  const { config, stage, prod } = fixture(t);
  const catalogue = JSON.parse(fs.readFileSync(config, 'utf8'));
  catalogue.sites.other = { source: '.', environments: { local: 'https://other.test' } };
  catalogue.sites.main.environments.custom = { url: 'https://registered.test', sourceProfile: 'stable', caution: true };
  fs.writeFileSync(config, JSON.stringify(catalogue));
  const args = { config, 'source-profile': 'preview' };
  const resolved = await resolveCatalogue(args, {});
  assert.deepEqual(
    resolved.sites.map((site) => site.sourceDir),
    [stage, prod],
  );
  const output = [];
  t.mock.method(console, 'log', (text) => output.push(text));
  assert.equal(await list(null, { ...args, json: true }), 0);
  const listed = JSON.parse(output.pop());
  assert.equal(listed.inEffect.env, 'prod');
  assert.equal(listed.inEffect.source, stage);
  assert.equal(listed.inEffect.sourceSelection.name, 'preview');
  assert.deepEqual(listed.resolved.sites, resolved.sites);
  assert.equal(await list(null, { ...args, url: 'https://override.test/?filter=private-value', json: true }), 0);
  const override = output.pop();
  assert.doesNotMatch(override, /private-value/);
  const custom = JSON.parse(override);
  assert.equal(custom.inEffect.url, 'https://override.test');
  assert.equal(custom.sites[0].source, stage);
  const declared = custom.sites[0].environments.find((env) => env.name === 'custom');
  assert.equal(declared.source, prod);
  assert.equal(declared.caution, true);
  assert.equal(declared.sourceSelection.name, 'stable');
});

test('a Solution-only profile uses the selected linked checkout without requiring a portal or browser page', async (t) => {
  const { config, project, solution } = fixture(t);
  const catalogue = JSON.parse(fs.readFileSync(config, 'utf8'));
  catalogue.sites.main = {
    sourceProfile: 'app',
    sourceProfiles: { app: { solutions: { branch: 'stage' } } },
    mirage: { runtime: { kind: 'model-driven' }, solutionRoots: ['Core'], port: 0 },
  };
  fs.writeFileSync(config, JSON.stringify(catalogue));
  const output = [];
  t.mock.method(console, 'log', (text) => output.push(text));
  assert.equal(await list(null, { config, json: true }), 0);
  const listed = JSON.parse(output.pop());
  assert.equal(listed.sites[0].sourceSelection.solutions.branch, 'stage');
  assert.deepEqual(listed.resolved.sites[0].solutionRoots, [solution]);
  const checks = await readyProject(project, { processEnv: {} });
  assert.equal(checks.completion.ok, true);
  assert.equal(checks.paths.ok, true);
  assert.equal(checks.doctor.ok, true, JSON.stringify(checks.doctor));
});

test('an explicit plug-in source without a registered assembly fails diagnostics instead of showing implicit builds', async (t) => {
  const { config, prod, stage, project } = fixture(t);
  const catalogue = JSON.parse(fs.readFileSync(config, 'utf8'));
  catalogue.sites.main.sourceProfiles.stable.plugins = { branch: 'stage' };
  catalogue.sites.main.mirage.pluginAssemblyBuilds = path.join(prod, 'compiled');
  fs.writeFileSync(config, JSON.stringify(catalogue));
  const missing = await inspectProjectPaths(project, { processEnv: {} });
  assert.deepEqual(
    missing.diagnostics.map((item) => [item.environment, item.code, item.file]),
    [['prod', 'PLUGIN_BUILD_MISSING', path.join(stage, 'compiled')]],
  );
  fs.mkdirSync(path.join(stage, 'compiled'));
  const output = [];
  t.mock.method(console, 'log', (text) => output.push(text));
  const args = { config, site: 'main', env: 'prod' };
  assert.equal(await list(null, { ...args, json: true }), 1);
  const listed = JSON.parse(output.pop());
  assert.equal(listed.inEffect.mirage.pluginAssemblyBuilds, path.join(stage, 'compiled'));
  assert.match(listed.problem, /no registered plug-in/i);
  const { report } = await collectDoctor({ ...args, mirage: true }, { processEnv: {} });
  assert.equal(report.ready, false);
  assert.match(report.reports[0].mirage.errors.join(' '), /no registered plug-in/i);
});
