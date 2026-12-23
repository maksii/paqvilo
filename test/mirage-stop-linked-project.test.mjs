// @test-kind contract: mirage status and stop --site find the runtime of the project that site maps with mirage.project, and no runtime of another site, against runtime doubles in this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { workspace, alive, stopped, portalProject } from './helpers/mirage-in-process.mjs';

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
  return { work, config, file, link, run, bySite };
}
const portal = (work) => {
  const project = portalProject(path.join(work.alternate, 'portal'));
  return { ...project, portals: project.portals.slice(0, 1) };
};
const standalone = () => ({ version: 2, runtime: { kind: 'dataverse-api' }, solutions: [] });
// A --project start without --config records its runtime beside the project file.
const ownershipFile = (project) => path.join(path.dirname(project), '.paqvilo', 'mirage', 'sessions.json');

/** Rewrites each record's selection as a start of an earlier version wrote it: without the site the command named. */
async function asEarlierRecord(file) {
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

test('stop --site finds a runtime that an earlier version recorded for the default site', async (t) => {
  const { work, file, run, bySite } = await linkedProject(t);
  const session = await work.start(['--project', file, '--port', '0']);
  await asEarlierRecord(ownershipFile(file));
  assert.deepEqual(await run('stop', ...bySite('contoso')), [session.pid]);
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

/** What the status of the recorded default site and the others list of another site name the runtime. */
async function named({ work, config }) {
  const output = async (...args) => {
    const result = await work.run(['mirage', ...args]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const report = async (...args) => JSON.parse(await output(...args, '--json'));
  const selected = ['status', '--config', config, '--site', 'fabrikam'];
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
  const seen = await named(fixture);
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
  const seen = await named(fixture);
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
  const seen = await named(fixture);
  assert.deepEqual(seen.status, ['fabrikam']);
  assert.deepEqual(
    seen.others.map((item) => item.site),
    ['fabrikam'],
  );
});
