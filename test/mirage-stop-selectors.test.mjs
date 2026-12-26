// @test-kind contract: mirage stop ends a runtime only when its ownership record confirms every selector given, and the printed stop command selects exactly its runtime for every kind of record.
// Which record a stop selects is decided from the ownership records, so the commands run in this process against runtime
// doubles (test/helpers/mirage-in-process.mjs). A shared organization has several portals in one record: that one is real.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspace, alive, stopped, hintCommands } from './helpers/mirage-in-process.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { workspace as realWorkspace } from './mirage-stop-workspace.mjs';

const portOf = (session) => new URL(session.url).port;
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const pairs = (options) => Object.entries(options).flatMap(([name, value]) => [`--${name}`, value]);

/** Two sites with two environments each, the same catalogue under another name beside it, and a project file. */
async function catalogueFolder(t) {
  const work = await workspace(t);
  const folder = path.join(work.directory, 'catalogue');
  const config = path.join(folder, 'paqvilo.config.yml');
  await work.writeCatalogue(config, { all: true });
  const document = { ...(await readJson(config)), portals: 'selected' };
  for (const site of Object.values(document.sites)) site.environments.test = 'https://other.example.invalid';
  const save = () => fs.writeFile(config, JSON.stringify(document));
  await save();
  const twin = path.join(folder, 'twin.yml');
  await fs.copyFile(config, twin);
  const project = path.join(work.directory, 'project.json');
  const portals = [{ id: 'main', path: path.join(work.alternate, 'portal') }];
  await fs.writeFile(project, JSON.stringify({ version: 2, defaultPortal: 'main', portals }));
  return { work, folder, config, twin, project, document, save };
}

const stopWith = async (work, options) => work.run(['mirage', 'stop', ...pairs(options), '--json']);
/** The PIDs a stop ended; a refused command (an unknown name or option) ended none. */
function stoppedPids(result) {
  const { stopped: ended, error } = JSON.parse(result.stdout);
  assert.ok(ended || error, result.stdout);
  return (ended ?? []).map(({ pid }) => pid);
}

/** Each selector alone contradicts the record; the runtime stays, with its port given and without. */
async function refusesEach(work, session, own, contradictions) {
  for (const [name, value] of Object.entries(contradictions))
    for (const port of name === 'port' ? [{}] : [{}, { port: portOf(session) }]) {
      const options = { ...own, ...port, [name]: value };
      const result = await stopWith(work, options);
      assert.deepEqual(stoppedPids(result), [], pairs(options).join(' '));
      await alive(session);
    }
}

const elsewhere = ({ work, twin, project }) => ({
  config: twin,
  site: 'second',
  repo: work.alternate,
  env: 'test',
  'source-profile': 'staging',
  source: path.join(work.alternate, 'portal'),
  project,
  portal: 'main',
  state: path.join(work.directory, 'other state.json'),
  'solution-root': work.alternate,
  port: '1',
  profile: 'team-a',
});

const KINDS = {
  'a Power Pages site': { start: {}, runtime: 'dataverse-api' },
  'a standalone runtime of a site': { start: { runtime: 'dataverse-api' }, runtime: 'model-driven' },
};
for (const [name, { start, runtime }] of Object.entries(KINDS))
  test(`a selector the record contradicts selects nothing: ${name}`, async (t) => {
    const fixture = await catalogueFolder(t);
    const { work, config } = fixture;
    const own = { config, site: 'first' };
    const session = await work.start(pairs({ ...own, ...start, repo: work.defaults, env: 'dev', port: '0' }));
    await refusesEach(work, session, own, { ...elsewhere(fixture), runtime });
    // The same selectors with the recorded values select it.
    const confirmed = { ...own, ...start, repo: work.defaults, env: 'dev', state: session.stateFile };
    const result = await stopWith(work, { ...confirmed, port: portOf(session) });
    assert.deepEqual(stoppedPids(result), [session.pid], result.stdout);
  });

test('a selector the record of a project runtime contradicts or does not know selects nothing', async (t) => {
  const fixture = await catalogueFolder(t);
  const { work, project, config } = fixture;
  const session = await work.start(pairs({ project, port: '0' }));
  const { project: _own, portal: _portal, ...others } = elsewhere(fixture);
  // The project maps the portal of the alternate checkout, so the other checkout is the one that contradicts it.
  const source = path.join(work.defaults, 'portal');
  await refusesEach(
    work,
    session,
    { project },
    { ...others, config, source, portal: 'side', runtime: 'dataverse-api' },
  );
  assert.deepEqual(stoppedPids(await stopWith(work, { project, port: portOf(session) })), [session.pid]);
});

test('PAQVILO_REPO selects like --repo, and --repo wins over it', async (t) => {
  const { work, folder, config } = await catalogueFolder(t);
  const own = { config, site: 'first' };
  const session = await work.start(pairs({ ...own, port: '0' }));
  await fs.writeFile(path.join(folder, '.env'), `PAQVILO_REPO=${work.alternate}\n`);
  await refusesEach(work, session, own, { site: 'first' });
  const result = await stopWith(work, { ...own, repo: work.defaults, port: portOf(session) });
  assert.deepEqual(stoppedPids(result), [session.pid], result.stdout);
});

test('a removed catalogue stops only the runtime whose record confirms the selectors', async (t) => {
  const fixture = await catalogueFolder(t);
  const { work, config } = fixture;
  const own = { config, site: 'first' };
  const session = await work.start(pairs({ ...own, port: '0' }));
  await fs.rm(config);
  await fs.rm(fixture.twin);
  await refusesEach(work, session, own, { ...elsewhere(fixture), runtime: 'dataverse-api' });
  assert.deepEqual(stoppedPids(await stopWith(work, own)), [session.pid]);
});

test('--portals all with a repository leaves the runtimes of another checkout', async (t) => {
  const { work, config } = await catalogueFolder(t);
  const kept = await work.start(pairs({ config, site: 'first', runtime: 'dataverse-api', port: '0' }));
  const result = await stopWith(work, { config, portals: 'all', repo: work.alternate });
  assert.deepEqual(stoppedPids(result), []);
  await alive(kept);
});

/** An ownership record as an earlier version wrote it: without what the start was given. */
async function asEarlierRecord(folder) {
  const file = path.join(folder, '.paqvilo', 'mirage', 'sessions.json');
  const records = await readJson(file);
  for (const { identity } of records.sessions) delete identity.selected;
  await fs.writeFile(file, JSON.stringify(records));
}

test('a record of an earlier version confirms a repository by its source folder and an environment never', async (t) => {
  const { work, folder, config } = await catalogueFolder(t);
  const own = { config, site: 'first' };
  const session = await work.start(pairs({ ...own, port: '0' }));
  await asEarlierRecord(folder);
  await refusesEach(work, session, own, { repo: work.alternate, env: 'dev' });
  const result = await stopWith(work, { ...own, repo: work.defaults, port: portOf(session) });
  assert.deepEqual(stoppedPids(result), [session.pid], result.stdout);
});

// ---- the printed command of every kind of record
const RECORDS = {
  'a catalogue site': ({ config }) => ({ config, site: 'first' }),
  'a source folder of a site': ({ config, work }) => ({
    config,
    site: 'first',
    source: path.join(work.alternate, 'portal'),
  }),
  'another checkout of a site': ({ config, work }) => ({ config, site: 'first', repo: work.alternate }),
  'a project file': ({ project }) => ({ project }),
  'a project file of a site': ({ project, config }) => ({ config, site: 'first', project }),
  'a standalone runtime of a site': ({ config }) => ({ config, site: 'first', runtime: 'dataverse-api' }),
  'a standalone runtime of a folder': () => ({ runtime: 'model-driven' }),
};
const EDITS = {
  'nothing was edited': () => {},
  'the site has another runtime kind': ({ first }) => (first.mirage.runtime = { kind: 'model-driven' }),
  'the site has another source': ({ first }) => (first.source = 'moved'),
  'the site maps a project': ({ first }, project) => (first.mirage.project = project),
  'the catalogue manages all portals': (_sites, _project, document) => (document.portals = 'all'),
};

for (const [edit, change] of Object.entries(EDITS))
  test(`the printed stop command of every kind of record selects exactly its runtime when ${edit}`, async (t) => {
    const fixture = await catalogueFolder(t);
    const { work, project, document, save } = fixture;
    const sessions = [];
    for (const [index, [name, options]] of Object.entries(RECORDS).entries()) {
      const state = path.join(work.directory, `state ${index}.json`);
      sessions.push([name, await work.start(pairs({ ...options(fixture), state, port: '0' }))]);
    }
    change(document.sites, project, document);
    await save();
    for (const [index, [name, session]] of sessions.entries()) {
      const reports = await work.replay(session.stop);
      assert.equal(reports.length, 1, name);
      assert.ok(reports[0].stdout.includes(session.url), `${name}: ${reports[0].stdout}`);
      await stopped(session);
      for (const [, other] of sessions.slice(index + 1)) await alive(other);
    }
  });

test('a renamed site: the printed stop and status commands select exactly its runtime by the record', async (t) => {
  const { work, config, document, save } = await catalogueFolder(t);
  const session = await work.start(pairs({ config, site: 'first', port: '0' }));
  const second = await work.start(pairs({ config, site: 'second', port: '0' }));
  document.sites = { renamed: document.sites.first, second: document.sites.second };
  document.defaultSite = 'renamed';
  await save();
  const listed = async (options) =>
    JSON.parse((await work.run(['mirage', 'status', ...pairs(options), '--json'])).stdout).sessions.map(
      ({ pid }) => pid,
    );
  assert.deepEqual(await listed({ config, site: 'first' }), [session.pid]);
  assert.deepEqual(await listed({ config, site: 'renamed' }), []);
  const port = portOf(session);
  assert.deepEqual(stoppedPids(await stopWith(work, { config, site: 'renamed', port })), []);
  for (const contradicts of [
    { port: portOf(second) },
    { repo: work.alternate },
    { env: 'test' },
    { portals: 'all', port: '1' },
  ])
    assert.deepEqual(stoppedPids(await stopWith(work, { config, site: 'first', ...contradicts })), []);
  await alive(session);
  const unknown = await stopWith(work, { config, site: 'invented' });
  assert.match(JSON.parse(unknown.stdout).error.message, /Unknown site "invented"/);
  const [report] = await work.replay(session.stop);
  assert.match(report.stdout, /for the removed site first of /);
  await stopped(session);
  await alive(second);
});

test('the stop command in a refused start selects the runtime that holds the state file', async (t) => {
  const { work, config } = await catalogueFolder(t);
  const state = path.join(work.directory, 'held state.json');
  const holder = await work.start(pairs({ config, site: 'second', state, port: '0' }));
  const refused = await work.run(['mirage', 'start', ...pairs({ config, site: 'first', state, port: '0' })]);
  assert.equal(refused.status, 1);
  const hint = /stop it with (.+) or pass --state/.exec(refused.stderr)?.[1];
  assert.ok(hint, refused.stderr);
  await work.replay(hint);
  await stopped(holder);
});

test(
  'a member of a shared organization is selected by its own port, also after its runtime kind was edited',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const work = await realWorkspace(t);
    const config = path.join(work.directory, 'shared.json');
    const site = (sourceDir, name) => ({
      source: sourceDir,
      environments: { dev: `https://${name}.example.invalid` },
      mirage: { port: 0 },
    });
    const document = {
      organizations: { local: { portals: ['one', 'two'], solutionRoots: [] } },
      sites: {
        one: site(path.join(work.defaults, 'portal'), 'one'),
        // Another export: two websites of one organization have different record ids.
        two: site(fileURLToPath(new URL('../test-browser/fixtures/enhanced/', import.meta.url)), 'two'),
      },
    };
    const save = () => fs.writeFile(config, JSON.stringify(document));
    await save();
    const session = await work.start(['--config', config, '--site', 'one']);
    const ports = Object.fromEntries(session.portals.map((portal) => [portal.id, new URL(portal.url).port]));
    const stop = async (name, port) => {
      const result = await work.run(['mirage', 'stop', '--config', config, '--site', name, '--port', port, '--json']);
      const report = JSON.parse(result.stdout);
      assert.equal(report.error, undefined, 'the selection is valid, whatever it finds');
      return report.stopped.map(({ pid }) => pid);
    };
    const refusesOtherPorts = async () => {
      assert.deepEqual(await stop('two', ports.one), [], 'the port of the other member');
      assert.deepEqual(await stop('one', ports.two), [], 'the port of the other member');
    };
    // The site leaves the organization and gets another runtime kind while its shared runtime keeps running.
    const { organizations } = document;
    const edit = async () => {
      delete document.organizations;
      document.sites.two.mirage.runtime = { kind: 'dataverse-api' };
      await save();
    };
    await refusesOtherPorts();
    await edit();
    await refusesOtherPorts();
    assert.deepEqual(await stop('two', ports.two), [session.pid], 'its own port, after the edit');
    // The command start prints names the member it was started for.
    document.organizations = organizations;
    delete document.sites.two.mirage.runtime;
    await save();
    const again = await work.start(['--config', config, '--site', 'two']);
    const [argv] = hintCommands(again.stop).commands;
    await edit();
    const replayed = JSON.parse((await work.run([...argv, '--json'])).stdout);
    assert.deepEqual(
      replayed.stopped.map(({ pid }) => pid),
      [again.pid],
    );
  },
);
