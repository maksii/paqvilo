// @test-kind contract: observed platform settings pass from the catalogue through init, list and doctor unchanged
// Observed platform behaviour (sites.<id>.mirage.observed): what a portal export cannot
// reveal. It passes through the catalogue, is validated as the
// Mirage validates it, is written into project files by mirage init and is reported by
// list and doctor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { createFixture, tempDirSync, withoutToolkitEnvironment } from './fixture.mjs';
import { loadConfig } from '../lense/config.mjs';
import { mirageReadiness } from '../lense/commands/mirage.mjs';
import { toolkitCommandHint, runToolkit as run } from './toolkit-cli.mjs';
import { runMirage } from './helpers/mirage-in-process.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
// Reads of one catalogue state run concurrently: each CLI process costs a quarter of a second to start.
const runAll = (...commands) => Promise.all(commands.map((args) => run(...args)));
const json = (result) => {
  assert.ok(result.stdout.trim(), result.stderr);
  return JSON.parse(result.stdout);
};
/**
 * The Mirage readiness of a catalogue site: what `doctor` reports as `mirage` for it (lense/commands/doctor.mjs asks
 * the same function). It is read here in this process: a `doctor` process per question costs seconds of start-up
 * and dependency checks that say nothing about observed behaviour. What `doctor` prints is read from the command.
 */
const mirageOf = async (config, site) =>
  mirageReadiness(await loadConfig({ config, site, env: 'dev' }, {}), {
    dependencies: { projects: [{ name: 'mirage', ready: true }] },
    checkPort: async () => true,
  });
/** A Mirage lifecycle command that starts no runtime, run in this process. */
const mirage = (...args) => runMirage(['mirage', ...args]);
const APPLIED = { loginPath: '/SignIn', webApiInnerError: 'all-errors' };
// As an earlier version wrote it: the text loads and has no effect.
const OBSERVED = { ...APPLIED, evidence: 'notes/observed-signin.json' };
const solutionXml = (name) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>2</Managed><Publisher><CustomizationPrefix>sample</CustomizationPrefix></Publisher><RootComponents /></SolutionManifest></ImportExportXml>`;

/** A synthetic portal, one Solution root and a catalogue writer for sites with the given mirage settings. */
function workspace(t) {
  const portal = createFixture();
  const work = tempDirSync('paqvilo-observed-');
  t.after(() => {
    portal.cleanup();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const root = path.join(work, 'solutions', 'Core');
  fs.mkdirSync(path.join(root, 'Other'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Other', 'Solution.xml'), solutionXml('Core'));
  const config = path.join(work, 'paqvilo.config.yml');
  const write = (sites) =>
    fs.writeFileSync(
      config,
      YAML.stringify({
        defaultSite: Object.keys(sites)[0],
        sites: Object.fromEntries(
          Object.entries(sites).map(([id, mirage]) => [
            id,
            {
              source: portal.dir,
              environments: { dev: 'https://portal.example.com' },
              mirage: { solutionRoots: [root], ...mirage },
            },
          ]),
        ),
      }),
    );
  return { work, config, write };
}

// Hang guard only: it runs real CLI commands and the runtimes they start; on a loaded slow host that is slow, not hung.
test(
  'mirage.observed passes through the catalogue to list and doctor; a malformed block is reported',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    withoutToolkitEnvironment(t);
    const { config, write } = workspace(t);
    write({ site: { observed: OBSERVED }, plain: {} });
    assert.deepEqual((await loadConfig({ config, site: 'site', env: 'dev' })).mirageConfig.observed, OBSERVED);
    assert.equal((await loadConfig({ config, site: 'plain', env: 'dev' })).mirageConfig.observed, null);

    const [list, printed] = await runAll(
      ['list', '--config', config, '--json'],
      ['doctor', '--config', config, '--site', 'site'],
    );
    const byId = Object.fromEntries(json(list).sites.map((site) => [site.name, site]));
    assert.deepEqual(byId.site.mirage.resolved.observed, OBSERVED);
    assert.equal(byId.plain.mirage.resolved.observed, null);

    const readiness = await mirageOf(config, 'site');
    assert.deepEqual([readiness.observed, readiness.observedSource], [APPLIED, 'catalogue']);
    assert.deepEqual(readiness.errors, []);
    assert.match(printed.stdout, /mirage observed \(catalogue\): loginPath \/SignIn, webApiInnerError all-errors$/m);
    const plain = await mirageOf(config, 'plain');
    assert.deepEqual([plain.observed, plain.observedSource], [null, null]);

    // Observed response headers are validated (names lowercased) and printed per response kind.
    write({
      headers: {
        observed: {
          headers: {
            page: { 'X-Content-Type-Options': 'nosniff' },
            webFile: { 'access-control-allow-origin': 'https://embed.example.com' },
          },
          evidence: 'notes/headers.json',
        },
      },
    });
    const headersPrinted = await run('doctor', '--config', config, '--site', 'headers');
    const headers = await mirageOf(config, 'headers');
    assert.deepEqual(headers.observed, {
      headers: {
        page: { 'x-content-type-options': 'nosniff' },
        webFile: { 'access-control-allow-origin': 'https://embed.example.com' },
      },
    });
    assert.match(
      headersPrinted.stdout,
      /mirage observed \(catalogue\): headers \(page x-content-type-options=nosniff; webFile access-control-allow-origin=https:\/\/embed\.example\.com\)$/m,
    );

    // An observation needs no text beside it. A value the Mirage does not know is a
    // Mirage configuration error; a block that is not an object is rejected with the catalogue.
    write({
      site: { observed: { loginPath: '/SignIn' } },
      other: { observed: { webApiInnerError: 'sometimes', evidence: 'notes/x.json' } },
    });
    const bare = await mirageOf(config, 'site');
    assert.deepEqual([bare.observed, bare.errors], [{ loginPath: '/SignIn' }, []]);
    const unknown = await mirageOf(config, 'other');
    assert.match(
      unknown.errors.join('\n'),
      /sites\.other\.mirage\.observed\.webApiInnerError must be all-errors or dataverse-errors/,
    );
    write({ site: { observed: '/SignIn' } });
    await assert.rejects(
      loadConfig({ config, site: 'site', env: 'dev' }),
      /sites\.site\.mirage\.observed must be an object/,
    );
  },
);

test('mirage init records observed behaviour on the project portal, and the project file then applies', async (t) => {
  const { work, config, write } = workspace(t);
  write({ site: { observed: OBSERVED, platform: { QueryLinkEntityLimit: 20, evidence: 'notes/limit.json' } } });
  const project = path.join(work, 'site.project.yml');
  const init = await mirage('init', '--config', config, '--site', 'site', '--out', project, '--json');
  assert.equal(init.status, 0, init.stdout + init.stderr);
  assert.deepEqual(JSON.parse(init.stdout).portal.observed, APPLIED);
  const written = YAML.parse(fs.readFileSync(project, 'utf8'));
  assert.deepEqual([written.portals[0].observed, written.platform], [APPLIED, { QueryLinkEntityLimit: 20 }]);
  const printed = await mirage('init', '--config', config, '--site', 'site', '--out', project, '--force');
  assert.equal(printed.status, 0, printed.stdout + printed.stderr);
  assert.match(printed.stdout, /observed {3}loginPath \/SignIn, webApiInnerError all-errors$/m);

  // With the project catalogued, its portal entry is what the Mirage applies; a catalogue
  // block that has changed since init is reported, not silently used.
  const changed = { loginPath: '/Account/Login', evidence: 'notes/observed-account-login.json' };
  write({ site: { project, observed: changed } });
  const doctor = await mirageOf(config, 'site');
  assert.deepEqual([doctor.observed, doctor.observedSource], [APPLIED, 'project']);
  const warning = doctor.warnings.find((item) => item.includes('sites.site.mirage.observed differs'));
  assert.match(warning, /observed differs from portal site in .*site\.project\.yml, whose observed behaviour applies/);
  const recommended = toolkitCommandHint([
    'mirage',
    'init',
    '--config',
    config,
    '--repo',
    work,
    '--site',
    'site',
    '--force',
  ]);
  assert.ok(warning.endsWith(`run ${recommended} to rewrite the project file`), warning);
  write({ site: { project, observed: OBSERVED } });
  const same = await mirageOf(config, 'site');
  assert.deepEqual([same.observed, same.observedSource], [APPLIED, 'project']);
  assert.doesNotMatch(same.warnings.join('\n'), /observed differs/);

  // An invalid block is refused before anything is written.
  const refused = path.join(work, 'refused.project.yml');
  write({ site: { observed: { loginPath: 'SignIn', evidence: 'notes/x.json' } } });
  const failed = await mirage('init', '--config', config, '--site', 'site', '--out', refused, '--json');
  assert.equal(failed.status, 1);
  assert.match(
    JSON.parse(failed.stdout).error.message,
    /sites\.site\.mirage\.observed\.loginPath must be a site-relative path such as \/SignIn/,
  );
  assert.equal(fs.existsSync(refused), false);
});

test('doctor and init read the observed settings of the deployment profiles', async (t) => {
  withoutToolkitEnvironment(t);
  const { work, config, write } = workspace(t);
  const deploymentProfiles = { default: 'dev', profiles: { dev: { pages: 'dev.json' }, test: { pages: 'test.json' } } };
  for (const id of ['dev', 'test']) fs.writeFileSync(path.join(work, `${id}.json`), '{}');
  const profiles = { dev: { loginPath: '/Account/Login' }, test: { webApiInnerError: null } };
  write({ site: { deploymentProfiles, observed: { ...APPLIED, profiles } } });
  const readiness = await mirageOf(config, 'site');
  assert.deepEqual(readiness.errors, []);
  assert.deepEqual(JSON.parse(JSON.stringify(readiness.observed)), { ...APPLIED, loginPath: '/Account/Login' });
  assert.deepEqual(readiness.observedProfiles, { profile: 'dev', settings: ['loginPath'], profiles });
  const printed = await run('doctor', '--config', config, '--site', 'site');
  assert.match(
    printed.stdout,
    /mirage observed per deployment profile: dev \(active\): loginPath \/Account\/Login; test: webApiInnerError null$/m,
  );

  const project = path.join(work, 'site.project.yml');
  const init = await mirage('init', '--config', config, '--site', 'site', '--out', project, '--json');
  assert.equal(init.status, 0, init.stdout + init.stderr);
  assert.deepEqual(YAML.parse(fs.readFileSync(project, 'utf8')).portals[0].observed, { ...APPLIED, profiles });
  write({ site: { project, deploymentProfiles, observed: { ...APPLIED, profiles } } });
  const same = await mirageOf(config, 'site');
  assert.deepEqual([same.observedSource, same.observed.loginPath], ['project', '/Account/Login']);
  assert.doesNotMatch(same.warnings.join('\n'), /observed differs/);

  write({ site: { deploymentProfiles, observed: { profiles: { tset: { loginPath: '/x' } } } } });
  const unknown = await mirageOf(config, 'site');
  assert.match(unknown.errors.join('\n'), /observed\.profiles names the unknown deployment profile 'tset'/);
});
