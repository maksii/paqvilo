// @test-kind contract: an aborted signal cancels a start with an AbortError and leaves nothing behind (docs/public-api.md, "Cancel a start")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createMirageContext, createSimulator, importSolutionData, preflight } from '../api.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { withoutToolkitEnvironment } from '../../test/fixture.mjs';
import { ITEM_ENTITY } from './support/simulation-pack-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const REASON = new Error('Invented reason to stop');
const aborted = (error) => {
  assert.equal(error.name, 'AbortError');
  assert.equal(error.code, 'ABORT_ERR');
  return true;
};
// The first request of the service tells the test that it runs. It never becomes ready when `never` is given.
const worker = `import http from 'node:http';
const [, , gate, never] = process.argv;
http.createServer((request, response) => {
  response.statusCode = never ? 503 : 200;
  response.end('invented');
}).listen(Number(process.env.PORT), '127.0.0.1', () => { if (gate) fetch(gate + '?pid=' + process.pid).catch(() => {}); });`;
const service = (...args) => ({
  name: 'worker',
  command: [process.execPath, 'worker.mjs', ...args],
  port: 0,
  readinessPath: '/',
});
const portal = (id) => ({
  [`portal-${id}/website.yml`]: `adx_name: Contoso ${id}\nadx_websiteid: ${id.repeat(8)}-1111-4111-8111-111111111111\n`,
  [`portal-${id}/web-pages/home/Home.webpage.yml`]: `adx_name: Home\nadx_partialurl: /\nadx_webpageid: ${id.repeat(8)}-2222-4222-8222-222222222222\n`,
});

async function sources(t, services = [service()]) {
  withoutToolkitEnvironment(t);
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-start-abort-',
    files: {
      ...portal('1'),
      ...portal('2'),
      'solution/Entities/x_item/Entity.xml': ITEM_ENTITY,
      'worker.mjs': worker,
      'temporary/.keep': '',
      'toolkit/.keep': '',
      'paqvilo.config.yml': JSON.stringify({
        sites: {
          contoso: {
            source: 'portal-1',
            environments: { local: 'http://127.0.0.1:8787' },
            mirage: {
              solutionRoots: ['./solution'],
              dataverse: { enabled: true, tls: false, tds: { enabled: false } },
              profiles: { full: { companionServices: services } },
            },
          },
        },
      }),
      'mirage.project.yml': JSON.stringify({
        version: 2,
        runtime: { kind: 'dataverse-api' },
        solutions: [{ id: 'core', path: './solution' }],
        dataverse: { enabled: true, tls: false, tds: { enabled: false } },
        companionServices: services,
      }),
    },
  });
  // Locks of companion ports and other temporary files go to a folder that only this test uses.
  const temporary = path.join(root, 'temporary');
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) {
    const before = process.env[name];
    process.env[name] = temporary;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  return {
    root,
    temporary,
    site: { config: path.join(root, 'paqvilo.config.yml'), site: 'contoso', profile: 'full' },
    project: { projectFile: path.join(root, 'mirage.project.yml') },
  };
}

/** The listeners, child processes and file watchers that this process keeps open. */
const handles = () => {
  const kinds = ['TCPServerWrap', 'ProcessWrap', 'FSEventWrap'];
  return process
    .getActiveResourcesInfo()
    .filter((name) => kinds.includes(name))
    .sort();
};
/**
 * Resolves when no handle is open beyond those of `before`. Node lists a closed handle until the system has returned
 * its pending request, which takes Windows a varying number of turns, and the helper that reads this process's start
 * time there ends by itself. A handle that stays open runs into the test's timeout.
 */
async function released(t, before, message) {
  const extra = () => {
    const known = [...before];
    return handles().filter((name) => !known.includes(name) || known.splice(known.indexOf(name), 1).length === 0);
  };
  while (extra().length) {
    if (t.signal.aborted) return t.diagnostic(`${message}: ${extra()}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
const files = async (folder) => (await fs.readdir(folder, { recursive: true })).sort();

for (const kind of ['site', 'project'])
  test(`a start of a ${kind} that is aborted in any phase rejects and leaves nothing behind`, async (t) => {
    const fixture = await sources(t);
    const stateFile = path.join(fixture.root, 'state', 'state.json');
    const options = { ...fixture[kind], stateFile, stateDir: path.join(fixture.root, 'toolkit') };
    const before = handles();
    const phases = [];
    const complete = await createSimulator({ ...options, onStartup: ({ phase }) => phases.push(phase) });
    ownedFixture(t).add(() => complete.close());
    await complete.close();
    // What a runtime that started and closed leaves is the measure for the aborted ones.
    const left = { temporary: await files(fixture.temporary), toolkit: await files(options.stateDir) };
    for (const phase of ['configuration', 'solution-import', 'state-restore', 'listener', 'companion-services'])
      assert.ok(phases.includes(phase), `the start reports ${phase}`);
    assert.equal(phases.at(-1), 'listener-ready');

    for (const stopAt of new Set(phases)) {
      const controller = new AbortController();
      const onStartup = ({ phase }) => phase === stopAt && controller.abort(REASON);
      await assert.rejects(createSimulator({ ...options, signal: controller.signal, onStartup }), (error) => {
        assert.equal(error.cause, REASON, stopAt);
        assert.equal(error.cleanupErrors, undefined, stopAt);
        return aborted(error);
      });
      await released(t, before, `still open after ${stopAt}`);
      assert.deepEqual(await files(fixture.temporary), left.temporary, `no temporary file after ${stopAt}`);
      assert.deepEqual(await files(options.stateDir), left.toolkit, `no record of a process after ${stopAt}`);
    }
    // The state file is free again, and a signal that aborts after the start does not stop the runtime.
    const controller = new AbortController();
    const sim = await createSimulator({ ...options, signal: controller.signal });
    ownedFixture(t).add(() => sim.close());
    controller.abort();
    assert.equal((await fetch(new URL('/_sim/api/status', sim.adminUrl))).status, 200);
  });

for (const kind of ['site', 'project'])
  test(`aborting a start of a ${kind} while its companion service gets ready ends the service`, async (t) => {
    const controller = new AbortController();
    let pid;
    const gate = http.createServer((request, response) => {
      pid = Number(new URL(request.url, 'http://127.0.0.1').searchParams.get('pid'));
      response.end();
      controller.abort(REASON);
    });
    await new Promise((resolve) => gate.listen(0, '127.0.0.1', resolve));
    ownedFixture(t).add(
      () =>
        new Promise((resolve) => {
          gate.close(resolve);
          gate.closeAllConnections();
        }),
    );
    const fixture = await sources(t, [service(`http://127.0.0.1:${gate.address().port}/`, 'never')]);
    const before = handles();
    const starting = createSimulator({ ...fixture[kind], watch: false, signal: controller.signal });
    await assert.rejects(starting, aborted);
    assert.ok(pid > 0, 'the service ran');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    await released(t, before, 'still open');
    assert.deepEqual(await files(fixture.temporary), ['.keep']);
  });

test('aborting the start of a second portal closes the first one', async (t) => {
  const { root } = await sources(t);
  const before = handles();
  const controller = new AbortController();
  let started = 0;
  const starting = createSimulator({
    sourceDir: path.join(root, 'portal-1'),
    additionalPortals: [{ sourceDir: path.join(root, 'portal-2') }],
    watch: false,
    signal: controller.signal,
    onStartup: ({ phase }) => phase === 'listener' && ++started === 2 && controller.abort(),
  });
  await assert.rejects(starting, aborted);
  assert.equal(started, 2, 'the first portal was listening');
  await released(t, before, 'still open');
});

test('createMirageContext rejects at each phase, and does not pass its signal to the runtimes it starts', async (t) => {
  const { site } = await sources(t);
  const { profile: _profile, ...selection } = site;
  const phases = [];
  await createMirageContext({ ...selection, onStartup: ({ phase }) => phases.push(phase) });
  assert.equal(phases.at(-1), 'context-ready');
  for (const stopAt of phases) {
    const controller = new AbortController();
    const onStartup = ({ phase }) => phase === stopAt && controller.abort(REASON);
    await assert.rejects(createMirageContext({ ...selection, signal: controller.signal, onStartup }), aborted, stopAt);
  }
  const controller = new AbortController();
  const context = await createMirageContext({ ...selection, signal: controller.signal });
  controller.abort();
  const sim = await context.createSimulator({ watch: false });
  ownedFixture(t).add(() => sim.close());
  await assert.rejects(context.createSimulator({ watch: false, signal: controller.signal }), aborted);
});

test('preflight and importSolutionData reject when the signal aborts while they read', async (t) => {
  const { root } = await sources(t);
  const before = handles();
  const roots = [path.join(root, 'solution')];
  const reading = new AbortController();
  const pack = {
    id: 'invented-abort',
    name: 'Invented abort',
    description: 'Aborts when the packs are read',
    matches: () => {
      reading.abort(REASON);
      return true;
    },
    presets: () => ({}),
  };
  const options = { sourceDir: path.join(root, 'portal-1'), solutionRoots: roots, packs: [pack] };
  await assert.rejects(preflight({ ...options, signal: reading.signal }), aborted);
  assert.equal(reading.signal.reason, REASON, 'the packs were read');
  const importing = new AbortController();
  const imported = importSolutionData(roots, { signal: importing.signal });
  importing.abort();
  await assert.rejects(imported, aborted);
  await released(t, before, 'still open');
});

test('an aborted signal rejects before anything is read, and another value is refused', async () => {
  const sourceDir = path.join('invented', 'missing');
  const calls = [
    ['createSimulator(options)', (signal) => createSimulator({ sourceDir, signal })],
    ['createMirageContext(options)', (signal) => createMirageContext({ config: 'missing.yml', signal })],
    ['preflight(options)', (signal) => preflight({ sourceDir, signal })],
    ['importSolutionData(roots, options)', (signal) => importSolutionData([sourceDir], { signal })],
  ];
  for (const [name, call] of calls) {
    await assert.rejects(call(AbortSignal.abort(REASON)), (error) => {
      assert.equal(error.cause, REASON, name);
      return aborted(error);
    });
    await assert.rejects(call({ aborted: 'no' }), {
      name: 'TypeError',
      message: `${name} requires signal to be an AbortSignal.`,
    });
  }
});
