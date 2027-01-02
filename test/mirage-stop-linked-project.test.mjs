// @test-kind contract: mirage status and stop --site find the runtime of the project that site maps with mirage.project, and no runtime of another site, also not of the default site its record holds, against runtime doubles and ownership records in this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { processIdentity, miragePaths, devTargetNames, portalSelection } from '../lense/commands/mirage.mjs';
import { loadConfig } from '../lense/config.mjs';
import { previewSessions } from '../lense/setup/preview.mjs';
import { stopSelectedPreview } from '../lense/setup/preview-command.mjs';
import { workspace, alive, stopped, portalProject, runMirage } from './helpers/mirage-in-process.mjs';
import { startupProgress } from '../lense/startup-progress.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';

/**
 * A folder with a one-portal project file and a catalogue whose default site is `fabrikam`. `linked` names the sites
 * that map the project; the catalogue is written again by `link`.
 */
async function linkedProject(t, { linked = ['contoso'], project = portal, besideCatalogue = false } = {}) {
  const work = await workspace(t);
  const config = path.join(work.cwd, 'paqvilo.config.yml');
  const shared = besideCatalogue ? work.cwd : path.join(work.directory, 'shared project');
  const file = path.join(shared, 'contoso.json');
  await fs.mkdir(shared, { recursive: true });
  await fs.writeFile(file, JSON.stringify(project(work)));
  const link = async (sites, to = config, mapped = file) => {
    await fs.mkdir(path.dirname(to), { recursive: true });
    const site = (name) => [
      name,
      {
        source: 'portal',
        environments: { dev: `https://${name}.example.test` },
        mirage: { solutionRoots: [], port: 0, ...(sites.includes(name) ? { project: mapped } : {}) },
      },
    ];
    const names = ['fabrikam', 'contoso', 'northwind'];
    await fs.writeFile(
      to,
      JSON.stringify({
        sourceRoot: work.defaults,
        defaultSite: 'fabrikam',
        sites: Object.fromEntries(names.map(site)),
      }),
    );
  };
  await link(linked);
  const run = async (action, ...args) => {
    const result = await work.run(['mirage', action, ...args, '--json']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    return (action === 'stop' ? report.stopped : report.sessions).map((item) => item.pid);
  };
  const bySite = (site, to = config) => ['--config', to, '--site', site];
  /** A stop with --port that leaves the runtime there: it stops nothing and says that the port is still in use. */
  const refused = async (...args) => {
    const result = await work.run(['mirage', 'stop', ...args, '--json']);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.stopped, []);
    assert.deepEqual(
      report.errors.map((item) => item.code),
      ['MIRAGE_STOP_PORT_IN_USE'],
    );
  };
  return { work, config, file, link, run, refused, bySite };
}
const portal = (work) => {
  const project = portalProject(path.join(work.alternate, 'portal'));
  return { ...project, portals: project.portals.slice(0, 1) };
};
const standalone = () => ({ version: 2, runtime: { kind: 'dataverse-api' }, solutions: [] });
// A --project start without --config records its runtime beside the project file.
const ownershipFile = (project) => path.join(path.dirname(project), '.paqvilo', 'mirage', 'sessions.json');

/** Removes from each record's selection whether the command named a site. */
async function withoutSiteNote(file) {
  const records = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const { identity } of records.sessions ?? records) delete identity.selected.site;
  await fs.writeFile(file, JSON.stringify(records));
}

for (const [kind, project] of [
  ['portal', portal],
  ['standalone', standalone],
])
  test(`stop --site finds the runtime a --project start left for the ${kind} project that site maps`, async (t) => {
    const { work, file, run, bySite } = await linkedProject(t, { project });
    const session = await work.start(['--project', file, '--port', '0']);
    assert.deepEqual(await run('status', ...bySite('northwind')), []);
    assert.deepEqual(await run('stop', ...bySite('northwind')), []);
    await alive(session);
    assert.deepEqual(await run('status', ...bySite('contoso')), [session.pid]);
    assert.deepEqual(await run('stop', '--site', 'contoso'), [session.pid]);
    await stopped(session);
  });

test('a record that does not say whether a site was named is selected by its project, not by the site that maps it', async (t) => {
  const { work, file, run, bySite } = await linkedProject(t, sameCheckout);
  const session = await work.start(['--project', file, '--port', '0']);
  await withoutSiteNote(ownershipFile(file));
  assert.deepEqual(await run('stop', ...bySite('contoso')), []);
  await alive(session);
  assert.deepEqual(await run('stop', '--project', file), [session.pid]);
  await stopped(session);
});

test('a runtime started for a named site is not another site’s, though both map its project', async (t) => {
  const { work, file, run, bySite } = await linkedProject(t, { linked: ['contoso', 'northwind'] });
  const session = await work.start([...bySite('contoso'), '--project', file, '--port', '0']);
  assert.deepEqual(await run('stop', ...bySite('northwind')), []);
  await alive(session);
  assert.deepEqual(await run('stop', ...bySite('contoso')), [session.pid]);
  await stopped(session);
});

test('a site named at the start keeps its runtime from the site that maps the project', async (t) => {
  const { work, file, run, bySite } = await linkedProject(t);
  const session = await work.start([...bySite('fabrikam'), '--project', file, '--port', '0']);
  assert.deepEqual(await run('stop', ...bySite('contoso')), []);
  await alive(session);
  assert.deepEqual(await run('stop', '--project', file), [session.pid]);
});

test('--project selects a runtime started for a site that is not the default, and --site narrows it', async (t) => {
  const { work, config, file, run, bySite } = await linkedProject(t);
  const session = await work.start([...bySite('contoso'), '--project', file, '--port', '0']);
  assert.deepEqual(await run('stop', '--config', config, '--site', 'northwind', '--project', file), []);
  await alive(session);
  assert.deepEqual(await run('status', '--project', file), [session.pid]);
  assert.deepEqual(await run('stop', '--project', file), [session.pid]);
  await stopped(session);
});

test('--project with --config and --port finds such a runtime after its project file changed', async (t) => {
  const { work, config, file, run, bySite } = await linkedProject(t);
  const session = await work.start([...bySite('contoso'), '--project', file, '--port', '0']);
  await fs.writeFile(file, JSON.stringify(standalone()));
  const { port } = new URL(session.url);
  assert.deepEqual(await run('stop', '--config', config, '--project', file, '--port', port), [session.pid]);
  await stopped(session);
});

test('a start that named no site belongs to neither of two sites that map its project', async (t) => {
  const { work, file, link, run, bySite } = await linkedProject(t);
  const session = await work.start(['--project', file, '--port', '0']);
  await link(['contoso', 'northwind']);
  for (const site of ['contoso', 'northwind']) assert.deepEqual(await run('stop', ...bySite(site)), [], site);
  await alive(session);
  assert.deepEqual(await run('stop', '--project', file), [session.pid]);
});

test('a site of the same name in another catalogue does not take the runtime', async (t) => {
  const { work, file, link, run, bySite } = await linkedProject(t);
  const session = await work.start(['--project', file, '--port', '0']);
  const other = path.join(path.dirname(file), 'paqvilo.config.yml');
  await link(['contoso'], other);
  assert.deepEqual(await run('stop', ...bySite('contoso', other)), []);
  await alive(session);
  assert.deepEqual(await run('stop', ...bySite('contoso')), [session.pid]);
});

test('a site maps the project file under another path to the same folder', async (t) => {
  const { work, config, file, link, run, bySite } = await linkedProject(t);
  const alias = path.join(work.directory, 'alias');
  await fs.symlink(path.dirname(file), alias, 'junction');
  await link(['contoso'], config, path.join(alias, path.basename(file)));
  const session = await work.start(['--project', file, '--port', '0']);
  assert.deepEqual(await run('stop', ...bySite('contoso')), [session.pid]);
});

// A project beside the catalogue that serves the sites' own checkout: the default site's selection reads it too.
const sameCheckout = {
  besideCatalogue: true,
  project: (work) => ({ ...portal(work), portals: [{ id: 'first', path: path.join(work.defaults, 'portal') }] }),
};

/** What the status of `selection` (a site) and the others list of another site name the runtime. */
async function named({ work, config }, ...selection) {
  const output = async (...args) => {
    const result = await work.run(['mirage', ...args]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const report = async (...args) => JSON.parse(await output(...args, '--json'));
  const selected = ['status', '--config', config, ...selection];
  const outside = ['status', '--config', config, '--site', 'northwind'];
  return {
    status: (await report(...selected)).sessions.map((item) => item.site),
    statusText: await output(...selected),
    others: (await report(...outside)).others,
    othersText: await output(...outside),
  };
}

test('status, stop and the other runtimes name the site that maps the project, not the recorded default', async (t) => {
  const fixture = await linkedProject(t, sameCheckout);
  const { work, config, file, bySite } = fixture;
  const session = await work.start(['--project', file, '--port', '0']);
  const record = await fs.readFile(ownershipFile(file), 'utf8');
  const seen = await named(fixture, '--site', 'contoso');
  assert.deepEqual(seen.status, ['contoso']);
  assert.match(seen.statusText, /^ready[^\n]* {2}\[contoso\] {2}http/);
  const [other] = seen.others;
  assert.equal(other.site, 'contoso');
  assert.match(other.status, /--site contoso$/);
  assert.match(seen.othersText, new RegExp(`${session.url} {2}\\[contoso\\] {2}list it with: .+--site contoso`));
  await work.replay(other.status);
  assert.equal(await fs.readFile(ownershipFile(file), 'utf8'), record, 'the record is unchanged');

  const text = await work.run(['mirage', 'stop', ...bySite('contoso', config)]);
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.match(text.stdout, new RegExp(`^ {2}stopped ${session.url} {2}\\[contoso\\]$`, 'm'));
  const again = await work.start(['--project', file, '--port', '0']);
  const stop = await work.run(['mirage', 'stop', '--project', file, '--json']);
  assert.deepEqual(
    JSON.parse(stop.stdout).stopped.map(({ pid, site }) => ({ pid, site })),
    [{ pid: again.pid, site: 'contoso' }],
  );
});

test('a runtime whose project two sites map is named by that project file', async (t) => {
  const fixture = await linkedProject(t, sameCheckout);
  const { work, file, link } = fixture;
  await work.start(['--project', file, '--port', '0']);
  await link(['contoso', 'northwind']);
  const seen = await named(fixture, '--project', file);
  assert.deepEqual(seen.status, [null]);
  const [other] = seen.others;
  assert.equal(other.site, null);
  assert.match(other.status, /--project /);
  for (const text of [seen.statusText, seen.othersText]) assert.ok(text.includes(`[${other.project}]`), text);
  const stop = await work.run(['mirage', 'stop', '--project', file]);
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  assert.ok(stop.stdout.includes(`[${other.project}]`), stop.stdout);
});

test('a runtime started for a named site keeps that name', async (t) => {
  const fixture = await linkedProject(t, sameCheckout);
  const { work, file, bySite } = fixture;
  await work.start([...bySite('fabrikam'), '--project', file, '--port', '0']);
  const seen = await named(fixture, '--site', 'fabrikam');
  assert.deepEqual(seen.status, ['fabrikam']);
  assert.deepEqual(
    seen.others.map((item) => item.site),
    ['fabrikam'],
  );
});

test("the recorded default site does not select another site's runtime", async (t) => {
  const { work, config, file, run, refused, bySite } = await linkedProject(t, sameCheckout);
  const session = await work.start(['--project', file, '--port', '0']);
  const port = new URL(session.url).port;
  assert.deepEqual(await run('status', ...bySite('fabrikam')), []);
  const report = await work.run(['mirage', 'stop', ...bySite('fabrikam')]);
  assert.equal(report.status, 0, report.stdout + report.stderr);
  assert.match(report.stdout, /^No toolkit-owned Mirage session for fabrikam\. 1 other .+--site contoso/);
  // Without selectors the folder's default site is selected, and --port does not make it the owner.
  assert.deepEqual(await run('stop', '--config', config), []);
  await refused(...bySite('fabrikam'), '--port', port);
  assert.deepEqual(await run('stop', ...bySite('fabrikam'), '--project', file), []);
  await alive(session);
  assert.deepEqual(await run('stop', ...bySite('contoso'), '--port', port), [session.pid]);
  await stopped(session);
});

test('the stop command a start prints does not name the default site of another site’s runtime', async (t) => {
  const { work, config, file } = await linkedProject(t, sameCheckout);
  const session = await work.start(['--project', file, '--port', '0']);
  assert.match(session.stop, /--project /);
  assert.doesNotMatch(session.stop, /--site/);
  await work.replay(session.stop);
  await stopped(session);
  // A runtime that is reused prints a command that stops it too.
  const first = await work.start(['--config', config, '--site', 'fabrikam', '--project', file, '--port', '0']);
  const reused = await work.start(['--project', file, '--port', '0']);
  assert.equal(reused.pid, first.pid);
  await work.replay(reused.stop);
  await stopped(first);
});

test('--project selects a runtime that named no site after the default site changed', async (t) => {
  const { work, config, file, run } = await linkedProject(t, sameCheckout);
  const session = await work.start(['--project', file, '--port', '0']);
  const catalogue = JSON.parse(await fs.readFile(config, 'utf8'));
  await fs.writeFile(config, JSON.stringify({ ...catalogue, defaultSite: 'northwind' }));
  assert.deepEqual(await run('status', '--project', file), [session.pid]);
  assert.deepEqual(await run('stop', '--project', file), [session.pid]);
  await stopped(session);
});

test('with two mapping sites the default one keeps the runtime that took its settings', async (t) => {
  const fixture = await linkedProject(t, { ...sameCheckout, linked: ['fabrikam', 'contoso'] });
  const { work, file, run, bySite } = fixture;
  const session = await work.start(['--project', file, '--port', '0']);
  assert.deepEqual(await run('stop', ...bySite('contoso')), []);
  assert.deepEqual(await run('stop', ...bySite('northwind')), []);
  await alive(session);
  assert.deepEqual(await run('stop', ...bySite('fabrikam')), [session.pid]);
  await stopped(session);
});

test('a runtime whose project two other sites map belongs to no site, only to its project file', async (t) => {
  const { work, config, file, link, run, bySite } = await linkedProject(t, sameCheckout);
  const session = await work.start(['--project', file, '--port', '0']);
  await link(['contoso', 'northwind']);
  for (const site of ['fabrikam', 'contoso', 'northwind'])
    assert.deepEqual(await run('stop', ...bySite(site)), [], site);
  assert.deepEqual(await run('stop', '--config', config), []);
  await alive(session);
  assert.deepEqual(await run('stop', '--project', file), [session.pid]);
});

/** A loopback stand-in for a preview, recorded for this process as a `--project` start without --site records one. */
async function recordedPreview(t, { config, file }) {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ pageCount: 1 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ownedFixture(t).add(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const paths = miragePaths(null, { config });
  const { pid } = process;
  const discovery = path.join(paths.discoveryRoot, `session-${pid}.json`);
  const sourceDir = path.join(path.dirname(config), 'portal');
  const identity = {
    project: file,
    scope: { version: 1, configFile: config, siteName: 'fabrikam', catalogueSite: 'fabrikam' },
    selected: { configFile: null, site: null },
  };
  const record = { pid, url, discovery, project: file, sourceDir, processIdentity: processIdentity(pid), identity };
  await fs.mkdir(paths.discoveryRoot, { recursive: true });
  await fs.mkdir(path.dirname(paths.ownershipFile), { recursive: true });
  await fs.writeFile(discovery, JSON.stringify({ pid, url, sourceDir, project: file }));
  await fs.writeFile(paths.ownershipFile, JSON.stringify({ sessions: [record] }));
  return { record, sourceDir };
}

test('the setup workspace shows and stops the runtime as the preview of the site that maps its project', async (t) => {
  const { config, file, link } = await linkedProject(t, sameCheckout);
  const { record, sourceDir } = await recordedPreview(t, { config, file });
  const sites = ['fabrikam', 'contoso', 'northwind'].map((id) => ({ id, sourceDir }));
  const shown = async () => (await previewSessions({ kind: 'config', file: config, sites })).map((item) => item.site);
  assert.deepEqual(await shown(), ['contoso']);
  const stops = [];
  const lifecycle = {
    miragePaths: () => ({}),
    ownedSessions: async () => [record],
    stopOwnedSessions: async ({ pids }) => {
      stops.push(pids);
      return { stopped: pids.map((pid) => ({ pid })) };
    },
  };
  const stop = (site) =>
    stopSelectedPreview({ pid: record.pid, port: new URL(record.url).port }, { file: config, site, lifecycle });
  await assert.rejects(stop('fabrikam'), /The selected preview changed/);
  await stop('contoso');
  assert.deepEqual(stops, [[record.pid]]);
  // No site owns it once two other sites map its project: it is no site's preview, whatever folder it serves.
  await link(['contoso', 'northwind']);
  assert.deepEqual(await shown(), [null]);
});

// @test-kind contract: a --project start without --site names the site that maps the project in its progress and its report, not the default site.
test('a start of a linked project names the site that maps it, not the default site', async (t) => {
  const { work, file } = await linkedProject(t);
  const startup = startupProgress({ write: () => {} });
  const argv = ['mirage', 'start', '--project', file, '--port', '0', '--json'];
  const result = await runMirage(argv, { cwd: work.cwd, host: work.host, startup });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { scope } = JSON.parse(result.stdout).launch;
  assert.deepEqual([scope.siteName, scope.catalogueSite], ['contoso', 'contoso']);
  const named = startup.events.map((event) => event.detail?.split(';')[0]);
  assert.ok(named.includes('contoso'), named.join());
  assert.ok(!named.includes('fabrikam'), named.join());
  // The runtime takes this site, and its setup page names it.
  assert.equal(work.host.launches[0].values.site, 'contoso');
});

// @test-kind contract: a start that names a site, and one of a project no site maps, keep the site they named before.
test('a named site and an unmapped project keep their names', async (t) => {
  const { work, config, file, link, bySite } = await linkedProject(t);
  const named = async (...selectors) => {
    const result = await work.run(['mirage', 'start', ...selectors, '--project', file, '--port', '0', '--json']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    await work.run(['mirage', 'stop', '--project', file]);
    return JSON.parse(result.stdout).launch.scope.catalogueSite;
  };
  assert.equal(await named(...bySite('northwind')), 'northwind');
  await link([]);
  assert.equal(await named('--config', config), 'fabrikam');
});

// @test-kind contract: a --project start without --config for a project no site maps names the project file in its progress, its setup page and its dev target, not the default site.
test('a start of a project no site maps names its project file, not the default site', async (t) => {
  const { work, config, file } = await linkedProject(t, { linked: [] });
  const startup = startupProgress({ write: () => {} });
  const argv = ['mirage', 'start', '--project', file, '--port', '0', '--json'];
  const result = await runMirage(argv, { cwd: work.cwd, host: work.host, startup });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const named = startup.events.map((event) => event.detail?.split(';')[0]);
  assert.ok(named.includes('contoso.json'), named.join());
  assert.ok(!named.includes('fabrikam'), named.join());
  assert.equal(JSON.parse(work.host.launches[0].environment.MIRAGE_SETUP_RUNTIME).site, undefined);
  const names = devTargetNames(await loadConfig({ config }), { project: file }, {});
  assert.deepEqual([names.siteName, names.chosen.site], ['contoso.json Mirage', '--project']);
});

// @test-kind contract: mirage dev names its browser targets by the site that maps the project, not the default site.
test('dev names the browser targets of a linked project by the mapping site', async (t) => {
  const { file, config } = await linkedProject(t);
  const cfg = await loadConfig({ config });
  assert.equal(cfg.siteName, 'fabrikam');
  const names = devTargetNames(cfg, { project: file }, {});
  assert.deepEqual(
    [names.siteName, names.mirageSite, names.chosen.site],
    ['contoso Mirage', 'contoso', 'mirage.project'],
  );
  const chosen = devTargetNames(cfg, { project: file, site: 'fabrikam' }, {});
  assert.deepEqual([chosen.siteName, chosen.chosen], ['fabrikam Mirage', undefined]);
  // A portal of a project with several portals: its setup page takes the site of the target.
  const running = [
    {
      cfg: { ...cfg, catalogueSite: 'fabrikam', siteName: 'first' },
      args: { project: file },
      session: { id: 'first', url: 'http://127.0.0.1:1' },
    },
  ];
  const { selection } = await portalSelection(cfg, { config }, running);
  assert.deepEqual([selection.initial.siteName, selection.initial.catalogueSite], ['first Mirage', 'contoso']);
});

// Every value of each selector. `port` is the port of one of the two runtimes, `env` a .env file beside the catalogue.
const SELECTORS = {
  config: [false, true],
  project: [false, true],
  site: [null, 'fabrikam', 'contoso', 'northwind'],
  env: [
    {},
    { PAQVILO_SITE: 'fabrikam' },
    { PAQVILO_SITE: 'contoso' },
    { PAQVILO_PORTALS: 'all' },
    { PAQVILO_SITE: 'fabrikam', PAQVILO_PORTALS: 'all' },
    { PAQVILO_SITE: 'contoso', PAQVILO_PORTALS: 'all' },
  ],
};
const STOP_SELECTORS = { ...SELECTORS, port: [null, 'linked', 'own'], portals: [null, 'selected', 'all'] };
const combinations = (values) =>
  Object.entries(values).reduce(
    (rows, [name, choices]) => rows.flatMap((row) => choices.map((choice) => ({ ...row, [name]: choice }))),
    [{}],
  );

/**
 * The guide's selection rule. `linked` is the runtime a --project start left for the project that contoso maps, `own`
 * the runtime of the default site fabrikam. 'refused': --portals all takes no option of a single runtime.
 */
function selectedBy({ project, site, env, port = null, portals = null }) {
  // --project names the runtimes itself; only --portals on the command line adds the other sites to it.
  const all = portals ? portals === 'all' : env.PAQVILO_PORTALS === 'all' && !site && !project;
  if (all && (project || port)) return 'refused';
  const sites = all ? ['fabrikam', 'contoso'] : [site ?? env.PAQVILO_SITE ?? 'fabrikam'];
  let selected;
  if (project) selected = !site || site === 'contoso' ? ['linked'] : [];
  else selected = ['own', 'linked'].filter((kind) => sites.includes(kind === 'own' ? 'fabrikam' : 'contoso'));
  return selected.filter((kind) => !port || kind === port).sort();
}

// @test-kind contract: the selection table of mirage stop and status: every combination of --config, --project, --site, --port, --portals, PAQVILO_SITE and PAQVILO_PORTALS selects by owner, so the default site never selects the linked runtime.
test('stop and status select by owner in every combination of their selectors', async (t) => {
  const { work, config, file } = await linkedProject(t);
  const dotenv = path.join(work.cwd, '.env');
  const starts = {
    linked: ['--project', file, '--port', '0'],
    own: ['--config', config, '--site', 'fabrikam', '--port', '0'],
  };
  const running = {};
  const restart = async () => {
    for (const [kind, args] of Object.entries(starts)) running[kind] ??= await work.start(args);
  };
  const select = async (action, row) => {
    const args = [
      ...(row.config ? ['--config', config] : []),
      ...(row.project ? ['--project', file] : []),
      ...(row.site ? ['--site', row.site] : []),
      ...(row.port ? ['--port', new URL(running[row.port].url).port] : []),
      ...(row.portals ? ['--portals', row.portals] : []),
    ];
    const lines = Object.entries(row.env).map(([name, value]) => `${name}=${value}\n`);
    await fs.writeFile(dotenv, lines.join(''));
    const result = await work.run(['mirage', action, ...args, '--json']);
    await fs.rm(dotenv);
    const report = JSON.parse(result.stdout);
    // A stop with --port that leaves the runtime on that port says so and exits 2; the selection is unchanged.
    const inUse = report.errors?.[0]?.code === 'MIRAGE_STOP_PORT_IN_USE';
    if (action === 'stop' && row.port && result.stdout && !/applies to a single runtime/.test(result.stdout)) {
      const kept = !report.stopped.some((item) => item.pid === running[row.port].pid);
      assert.deepEqual([result.status, inUse], kept ? [2, true] : [0, false], result.stdout);
    }
    if (result.status !== 0 && !inUse)
      return /applies to a single runtime/.test(result.stdout) ? 'refused' : report.errors[0].message;
    const listed = (action === 'stop' ? report.stopped : report.sessions).map((item) => item.pid);
    return Object.keys(running)
      .filter((kind) => listed.includes(running[kind].pid))
      .sort();
  };
  const wrong = [];
  for (const [action, values] of [
    ['status', SELECTORS],
    ['stop', STOP_SELECTORS],
  ])
    for (const row of combinations(values)) {
      await restart();
      const expected = selectedBy(row);
      const actual = await select(action, row);
      if (String(actual) !== String(expected))
        wrong.push(`${action} ${JSON.stringify(row)}: ${actual}, not ${expected}`);
      if (action === 'stop' && Array.isArray(actual)) for (const kind of actual) delete running[kind];
    }
  assert.deepEqual(wrong, []);

  // Neither action takes --all, and status takes neither --port nor --portals.
  for (const args of [
    ['stop', '--all'],
    ['status', '--all'],
    ['status', '--port', '8787'],
    ['status', '--portals', 'all'],
  ]) {
    const result = await work.run(['mirage', ...args, '--json']);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.equal(JSON.parse(result.stdout).errors[0].code, 'unsupported_option', args.join(' '));
  }
});

// @test-kind contract: the stop command a start of a linked project printed stops it also when the catalogue environment selects every site.
test('the printed stop command of a linked start stops it under PAQVILO_PORTALS=all', async (t) => {
  const { work, config, file } = await linkedProject(t);
  for (const selectors of [[], ['--config', config]]) {
    const session = await work.start([...selectors, '--project', file, '--port', '0']);
    await fs.writeFile(path.join(work.cwd, '.env'), 'PAQVILO_PORTALS=all\n');
    await work.replay(session.stop);
    await stopped(session);
    await fs.rm(path.join(work.cwd, '.env'));
  }
});
