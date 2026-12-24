// @test-kind contract: a Mirage command says what it could not do: a stop that leaves a runtime, a project file that does not load, a site name the catalogue does not have, an address or a configuration file that is none
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { miragePaths, updateOwnedSessions, whoami, whoamiAddress } from '../lense/commands/mirage.mjs';
import { loadCatalogue } from '../lense/config.mjs';
import { startOnPair, workspace, portalProject, alive, stopped } from './helpers/mirage-in-process.mjs';
import { tempDir } from './fixture.mjs';
import { boundedCommand } from './helpers/bounded-command.mjs';

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
const paqvilo = (t, args, cwd, env = {}) =>
  boundedCommand(t, process.execPath, [cli, ...args], { cwd, env: { ...clean, ...env } });

/** Removes the start identity from the record of `pid`: a stop can then not verify that the process is the runtime. */
const unverifiable = (stateDir, pid) =>
  updateOwnedSessions(miragePaths({ stateDir }), (sessions) =>
    sessions.map((entry) => {
      if (entry.pid !== pid) return entry;
      const { processIdentity: _, ...record } = entry;
      return record;
    }),
  );

async function reportsUnverified(work, stateDir, selection, portals) {
  const [kept, ended] = portals;
  await unverifiable(stateDir, kept.pid);
  const stop = await work.run(['mirage', 'stop', ...selection, '--json']);
  const report = JSON.parse(stop.stdout);
  assert.equal(stop.status, 2, stop.stdout + stop.stderr);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.errors.map(({ code, pid }) => [code, pid]),
    [['MIRAGE_STOP_UNVERIFIED', kept.pid]],
  );
  assert.deepEqual(
    report.stopped.map(({ pid }) => pid),
    [ended.pid],
  );
  assert.equal(
    (report.foreground ?? []).some(({ pid }) => pid === kept.pid),
    false,
    'a recorded runtime is not a foreground one',
  );
  await alive(kept);
  await stopped(ended);
  assert.equal((await work.run(['mirage', 'stop', ...selection])).status, 2, 'the printed answer fails as well');
}

test('a stop of every catalogue portal fails when one runtime could not be verified', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'every portal', 'paqvilo.config.yml');
  await work.writeCatalogue(config, { all: true });
  const { portals } = await work.start(['--config', config, '--port', '0']);
  await reportsUnverified(work, path.join(path.dirname(config), '.paqvilo'), ['--config', config], portals);
});

test('a stop of every project portal fails when one runtime could not be verified', async (t) => {
  const work = await workspace(t);
  const file = path.join(work.directory, 'project', 'paqvilo.mirage.json');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, JSON.stringify(portalProject(path.join(work.defaults, 'portal'))));
  const { started } = await startOnPair(work, (base) => ['--project', file, '--port', base]);
  await reportsUnverified(work, path.join(path.dirname(file), '.paqvilo'), ['--project', file], started.portals);
});

test('a process ID that another folder recorded for an earlier process does not hide the runtime', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'earlier', 'paqvilo.config.yml');
  await work.writeCatalogue(config);
  const started = await work.start(['--config', config, '--port', '0']);
  const folder = (directory) => miragePaths({ stateDir: path.join(directory, '.paqvilo') });
  let own;
  // The selection's own folder still lists the number for a process that is gone; the working folder lists the runtime.
  await updateOwnedSessions(folder(path.dirname(config)), ([entry]) => {
    own = entry;
    return [{ ...entry, processIdentity: 'an earlier process' }];
  });
  await updateOwnedSessions(folder(work.cwd), () => [own]);
  const stop = await work.run(['mirage', 'stop', '--config', config, '--json']);
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  const report = JSON.parse(stop.stdout);
  assert.deepEqual(
    report.stopped.map(({ pid, graceful }) => [pid, graceful]),
    [[started.pid, true]],
  );
  assert.equal(report.pruned.length, 1);
  await stopped(started);
});

test('init --force keeps the earlier project file when the new one does not load', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'init', 'paqvilo.config.yml');
  await work.writeCatalogue(config);
  for (const name of ['site.mirage.yml', 'site.mirage.json']) {
    const file = path.join(path.dirname(config), name);
    const init = (...rest) => work.run(['mirage', 'init', '--config', config, '--out', file, ...rest]);
    assert.equal((await init()).status, 0);
    const earlier = `${name.endsWith('.json') ? '' : '# written by hand\r\n'}${await fs.readFile(file, 'utf8')}`;
    await fs.writeFile(file, earlier);
    // Two personal files beside a project are refused when it loads.
    const personal = ['yml', 'json'].map((type) => path.join(path.dirname(config), `site.mirage.local.${type}`));
    for (const local of personal) await fs.writeFile(local, '{}');
    const failed = await init('--force');
    assert.equal(failed.status, 1, failed.stdout);
    assert.match(failed.stderr, /The generated project file did not load, so the earlier file was kept: /);
    assert.equal(await fs.readFile(file, 'utf8'), earlier);
    await fs.rm(file);
    const first = await init();
    assert.equal(first.status, 1);
    assert.match(first.stderr, /The generated project file did not load and was removed: /);
    await assert.rejects(fs.access(file), { code: 'ENOENT' });
    assert.deepEqual(
      (await fs.readdir(path.dirname(file))).filter((entry) => entry.endsWith('.tmp')),
      [],
    );
    for (const local of personal) await fs.rm(local);
  }
});

test('a site name the catalogue does not have is refused by the commands that read its Mirage settings', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'typo', 'paqvilo.config.yml');
  await work.writeCatalogue(config, { all: true });
  const project = path.join(path.dirname(config), 'paqvilo.mirage.json');
  await fs.writeFile(project, JSON.stringify(portalProject(path.join(work.defaults, 'portal'))));
  const source = ['--source', path.join(work.defaults, 'portal')];
  const message = /Unknown Mirage configuration 'frist'\. .*first/;
  for (const [args, env] of [
    [['serve', '--project', project, '--site', 'frist', '--port', '0']],
    [['serve', ...source, '--site', 'frist', '--port', '0']],
    [['data', 'generate', '--pack', 'invented', '--site', 'frist']],
    [['data', 'generate', '--pack', 'invented', '--project', project, '--site', 'frist']],
    [['serve', '--port', '0'], { PAQVILO_SITE: 'frist' }],
  ]) {
    const result = await paqvilo(t, ['mirage', ...args, '--config', config], path.dirname(config), env);
    assert.equal(result.status, 1, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout + result.stderr, message, args.join(' '));
  }
});

test('whoami takes an address without its scheme and refuses one that is none as it was typed', async (t) => {
  for (const [typed, asked] of [
    ['localhost:8787', 'http://localhost:8787'],
    ['127.0.0.1:8787', 'http://127.0.0.1:8787'],
    ['[::1]:8787', 'http://[::1]:8787'],
    ['localhost', 'http://localhost'],
    ['http://127.0.0.1:8787', 'http://127.0.0.1:8787'],
    ['https://localhost:8787/page', 'https://localhost:8787/page'],
  ])
    assert.equal(whoamiAddress(null, { url: typed }), asked);
  for (const typed of ['ftp://127.0.0.1', 'http://', 'not an address', 'localhost:99999'])
    assert.throws(() => whoamiAddress(null, { url: typed }), {
      message: `--url ${typed} is not an HTTP address. Pass one such as http://127.0.0.1:8787.`,
    });
  // The loopback rule stays: another machine is never asked.
  for (const typed of ['example.org:8787', '0.0.0.0:8787', 'portal:8787']) {
    const lines = [];
    const log = t.mock.method(console, 'log', (line) => lines.push(line));
    assert.equal(await whoami(null, { url: typed, json: true }), 1);
    log.mock.restore();
    const [error] = JSON.parse(lines[0]).errors;
    assert.equal(error.code, 'NOT_LOOPBACK');
    assert.ok(error.message.startsWith(`http://${typed} is not a loopback address.`), error.message);
  }
});

test('a configuration file that is a folder is named as one, and only a missing catalogue counts as removed', async (t) => {
  const folder = await tempDir('paqvilo-folder-catalogue-');
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const catalogue = path.join(folder, 'catalogue.yml');
  await fs.mkdir(catalogue);
  const refusal = (file) => `${path.relative(folder, file)} is a directory; give a file path.`;
  for (const args of [
    ['lense', 'list'],
    ['mirage', 'stop'],
    ['mirage', 'status'],
    ['mirage', 'whoami'],
  ]) {
    const result = await paqvilo(t, [...args, '--config', 'catalogue.yml', '--json'], folder);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(JSON.parse(result.stdout).error.message, refusal(catalogue), args.join(' '));
  }
  const removed = await paqvilo(t, ['mirage', 'stop', '--config', 'gone.yml', '--json'], folder);
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.match(JSON.parse(removed.stdout).message, /for the removed catalogue /);

  // The personal file and the environment file beside the catalogue are read the same way.
  const config = path.join(folder, 'paqvilo.config.yml');
  await fs.writeFile(config, 'sites:\n  first:\n    source: portal\n');
  for (const name of ['paqvilo.config.local.yml', '.env']) {
    const file = path.join(folder, name);
    await fs.mkdir(file);
    assert.throws(
      () => loadCatalogue({ config, cwd: folder }, {}),
      (error) => {
        assert.equal(error.code, 'configuration_error');
        assert.match(error.message, /is a directory; give a file path\.$/);
        assert.ok(error.message.includes(name), error.message);
        return true;
      },
    );
    await fs.rmdir(file);
  }
  // A caller's reader keeps its own refusal.
  const refused = Object.assign(new Error('too large'), { code: 'invented' });
  assert.throws(
    () =>
      loadCatalogue({ config, cwd: folder }, {}, () => {
        throw refused;
      }),
    refused,
  );
  await fs.writeFile(path.join(folder, '.env'), '\uFEFFPAQVILO_SITE=first\n');
  assert.equal(loadCatalogue({ config, cwd: folder }, {}).settings.values.PAQVILO_SITE, 'first');
});

test(
  'a configuration file without read permission is refused with its problem',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  async (t) => {
    const folder = await tempDir('paqvilo-unreadable-catalogue-');
    t.after(() => fs.rm(folder, { recursive: true, force: true }));
    const config = path.join(folder, 'paqvilo.config.yml');
    await fs.writeFile(config, 'sites: {}\n', { mode: 0 });
    assert.throws(() => loadCatalogue({ config, cwd: folder }, {}), {
      code: 'configuration_error',
      message: 'paqvilo.config.yml cannot be accessed (permission denied); check its permissions.',
    });
  },
);

test('a serve ends when it cannot publish its runtimes', async (t) => {
  const work = await workspace(t);
  const directory = path.join(work.directory, 'unpublished');
  await fs.mkdir(path.join(directory, '.paqvilo'), { recursive: true });
  // A file where the folder of the session records belongs.
  await fs.writeFile(path.join(directory, '.paqvilo', 'simulator'), '');
  const portals = path.join(directory, 'paqvilo.mirage.json');
  await fs.writeFile(portals, JSON.stringify(portalProject(path.join(work.defaults, 'portal'))));
  for (const [kind, ...source] of [
    ['several portals', '--project', portals],
    ['one portal', '--source', path.join(work.defaults, 'portal')],
    ['standalone', '--runtime', 'dataverse-api'],
  ]) {
    const serve = ['mirage', 'serve', ...source, '--port', '0', '--no-watch'];
    const state = path.join(directory, `${kind}.json`);
    const result = await paqvilo(t, [...serve, '--state', state], directory);
    assert.equal(result.status, 1, `${kind}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout + result.stderr, /simulator already exists/, `${kind}: the reason is the first failure`);
  }
});
