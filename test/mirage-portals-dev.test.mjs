// @test-kind contract: one development session over several portals ends as a whole on Ctrl+C, reports a runtime that ends by itself and runs the declared app servers
//
// `mirage dev` with several portals, run in this process against runtime doubles (test/helpers/mirage-in-process.mjs).
// The browser is never reached: every test ends the session at the last line the command prints before it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { portalProject, runMirage, workspace } from './helpers/mirage-in-process.mjs';
import { holdLoopbackPort } from '../mirage/lib/loopback-port.mjs';

const LAST_LINE = /^stop {8}/;

/**
 * `mirage dev` with the given selectors. `atLastLine` runs when the command is about to open the browser. A command that
 * does not listen for Ctrl+C there would open it, so that fails the command.
 */
const develop = (work, selectors, atLastLine) =>
  runMirage(['mirage', 'dev', ...selectors, '--headless'], {
    cwd: work.cwd,
    host: work.host,
    onOutput(line) {
      if (!LAST_LINE.test(line)) return;
      if (!process.listenerCount('SIGINT')) throw new Error('Nothing handles Ctrl+C before the browser opens.');
      atLastLine();
    },
  });

async function twoSites(t) {
  const work = await workspace(t);
  const config = path.join(work.directory, 'paqvilo.config.yml');
  await work.writeCatalogue(config, { all: true });
  return { work, selectors: ['--config', config, '--portals', 'all'] };
}

const running = (work) => work.host.launches.map((runtime) => runtime.running);

/** Resolves when a start has returned: that is when it stops listening for Ctrl+C. */
function startReturned() {
  const { promise, resolve } = Promise.withResolvers();
  const removed = (name) => {
    if (name !== 'SIGINT') return;
    process.off('removeListener', removed);
    resolve();
  };
  process.on('removeListener', removed);
  return promise;
}

test('Ctrl+C while one of several portals still starts ends the session and stops the portals that run', async (t) => {
  const { work, selectors } = await twoSites(t);
  const { spawnRuntime } = work.host;
  let interrupted;
  work.host.spawnRuntime = (...args) => {
    const child = spawnRuntime(...args);
    if (work.host.launches.length === 2) {
      const held = work.host.launches[1].hold('/_sim/api/status');
      interrupted = Promise.all([held.asked, returned]).then(() => {
        assert.deepEqual(running(work), [true, true]);
        process.emit('SIGINT', 'SIGINT');
      });
    }
    return child;
  };
  const returned = startReturned();
  const result = await develop(work, selectors, () => {
    throw new Error('The session went on after Ctrl+C.');
  });
  await interrupted;
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^paqvilo: Mirage startup was interrupted; the starting process was stopped\.$/m);
  assert.doesNotMatch(result.stdout, /FAILED/);
  assert.match(result.stdout, /^mirage {3}stopped (first|second) http/m);
  assert.deepEqual(running(work), [false, false]);
  assert.equal(process.listenerCount('SIGINT'), 0);
});

test('Ctrl+C right after several portals have started stops them all', async (t) => {
  const { work, selectors } = await twoSites(t);
  const result = await develop(work, selectors, () => process.emit('SIGINT', 'SIGINT'));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^mirage {3}stopped first http/m);
  assert.match(result.stdout, /^mirage {3}stopped second http/m);
  assert.deepEqual(running(work), [false, false]);
  assert.equal(process.listenerCount('SIGINT'), 0);
});

test('a session with several portals names the runtime that ends by itself and ends with the last one', async (t) => {
  const { work, selectors } = await twoSites(t);
  const result = await develop(work, selectors, () => {
    const runtimeOf = (site) => work.host.launches.find((runtime) => runtime.values.site === site);
    runtimeOf('second').end({ code: 3 });
    runtimeOf('first').end({ code: 0 });
    // Ends a session that did not notice; one that did has already ended by then.
    setImmediate(() => process.emit('SIGINT', 'SIGINT'));
  });
  assert.equal(result.status, 1, 'a runtime that failed fails the command');
  const lines = result.stdout.split('\n');
  const [second, log, first] = lines.slice(lines.findIndex((line) => LAST_LINE.test(line)) + 1);
  assert.match(
    second,
    /^mirage {3}second http\S+ \(pid \d+\) exited \(code 3\); the other Mirages of this session keep running$/,
  );
  assert.match(log, /^mirage {3}see the runtime log: /);
  assert.match(first, /^mirage {3}first http\S+ \(pid \d+\) stopped; ending this development session$/);
});

const APP_SERVER = `
import fs from 'node:fs';
import http from 'node:http';
fs.appendFileSync('starts.txt', process.env.PAQVILO_MIRAGE_URL + '\\n');
http.createServer((request, response) => response.end('ready')).listen(Number(process.argv[2]), '127.0.0.1');
`;

async function freePort() {
  const held = await holdLoopbackPort();
  const { port } = held.address();
  await new Promise((resolve) => held.close(resolve));
  return port;
}

/** A Code App in the folder `name`: its configuration entry and the origins its server was started for. */
async function codeApp(work, name, port) {
  const folder = path.join(work.directory, name);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'power.config.json'), '{}');
  await fs.writeFile(path.join(folder, 'server.mjs'), APP_SERVER);
  return {
    entry: {
      name,
      dir: `./${name}`,
      localAppUrl: `http://127.0.0.1:${port}/`,
      devServer: { command: [process.execPath, 'server.mjs', String(port)] },
    },
    starts: () => fs.readFile(path.join(folder, 'starts.txt'), 'utf8').catch(() => ''),
  };
}

/** The selectors of a catalogue whose two sites declare one Code App each. */
async function twoSitesWithApps(work, apps) {
  const config = path.join(work.directory, 'paqvilo.config.yml');
  await work.writeCatalogue(config, { all: true });
  const catalogue = JSON.parse(await fs.readFile(config, 'utf8'));
  Object.values(catalogue.sites).forEach((site, index) => (site.mirage.codeApps = [apps[index].entry]));
  await fs.writeFile(config, JSON.stringify(catalogue));
  return ['--config', config, '--portals', 'all'];
}

test('two sites with different Code Apps on one address are refused before a server starts', async (t) => {
  const work = await workspace(t);
  const port = await freePort();
  const apps = [await codeApp(work, 'alpha', port), await codeApp(work, 'beta', port)];
  const result = await develop(work, await twoSitesWithApps(work, apps), () => process.emit('SIGINT', 'SIGINT'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Code apps alpha and beta share the dev server http:\S+; give each app its own port\./);
  assert.deepEqual([await apps[0].starts(), await apps[1].starts()], ['', '']);
  assert.deepEqual(running(work), [false, false]);
});

test('two sites with the same Code App share its server', async (t) => {
  const work = await workspace(t);
  const app = await codeApp(work, 'shared-items', await freePort());
  const result = await develop(work, await twoSitesWithApps(work, [app, app]), () => process.emit('SIGINT', 'SIGINT'));
  assert.equal(result.status, 0, result.stderr);
  const first = work.host.launches.find((runtime) => runtime.values.site === 'first');
  assert.equal(await app.starts(), `${first.url}\n`);
  assert.deepEqual(running(work), [false, false]);
});

test('a project with several portals starts its Code App dev servers once and stops them with the session', async (t) => {
  const work = await workspace(t);
  const app = await codeApp(work, 'invented-items', await freePort());
  const { localAppUrl } = app.entry;
  const project = path.join(work.directory, 'mirage.project.json');
  await fs.writeFile(
    project,
    JSON.stringify({
      ...portalProject(path.join(work.defaults, 'portal')),
      codeApps: [app.entry],
    }),
  );
  let answered;
  const result = await develop(work, ['--project', project, '--port', '0'], () => {
    answered = fetch(localAppUrl).then((response) => response.text());
    void answered.finally(() => process.emit('SIGINT', 'SIGINT'));
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await answered, 'ready');
  const first = work.host.launches.find((runtime) => runtime.values.portal === 'first');
  assert.equal(await app.starts(), `${first.url}\n`);
  await assert.rejects(fetch(localAppUrl), /fetch failed/);
  assert.deepEqual(running(work), [false, false]);
});
