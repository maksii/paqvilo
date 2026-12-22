// @test-kind contract: an aborted signal cancels a start with an AbortError and leaves nothing behind (docs/public-api.md, "Cancel a start")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createMirageContext, createSimulator, importSolutionData, preflight } from '../api.mjs';
import { loadConfig } from '../../lense/config.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { withoutToolkitEnvironment } from '../../test/fixture.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';
import { ITEM_ENTITY } from './support/simulation-pack-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const REASON = new Error('Invented reason to stop');
const aborted = (error) => {
  assert.equal(error.name, 'AbortError');
  assert.equal(error.code, 'ABORT_ERR');
  assert.equal(error.cause, REASON);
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
  const config = path.join(root, 'paqvilo.config.yml');
  return {
    root,
    temporary,
    site: { config, site: 'contoso', profile: 'full' },
    project: { projectFile: path.join(root, 'mirage.project.yml') },
    'shared organization': {
      sourceDir: path.join(root, 'portal-1'),
      projectRoot: root,
      startupProfile: (await loadConfig({ config, site: 'contoso' }, {})).mirageConfig.profiles.full,
      additionalPortals: [{ sourceDir: path.join(root, 'portal-2') }],
    },
  };
}

/** The listeners, child processes and file watchers that this process keeps open. */
async function handles() {
  // Node lists a closed handle until its close callback has run. Those run after the immediates of a turn, so the
  // second immediate is the first one that sees the result.
  for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
  const kinds = ['TCPServerWrap', 'ProcessWrap', 'FSEventWrap'];
  return process
    .getActiveResourcesInfo()
    .filter((name) => kinds.includes(name))
    .sort();
}
const files = async (folder) => (await fs.readdir(folder, { recursive: true })).sort();

for (const kind of ['site', 'project'])
  test(`a start of a ${kind} that is aborted in any phase rejects and leaves nothing behind`, async (t) => {
    const fixture = await sources(t);
    const stateFile = path.join(fixture.root, 'state', 'state.json');
    const options = { ...fixture[kind], stateFile, stateDir: path.join(fixture.root, 'toolkit') };
    const before = await handles();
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
      assert.deepEqual(await handles(), before, `no handle stays open after ${stopAt}`);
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

for (const kind of ['site', 'project', 'shared organization'])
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
    const before = await handles();
    const starting = createSimulator({ ...fixture[kind], watch: false, signal: controller.signal });
    await assert.rejects(starting, aborted);
    assert.ok(pid > 0, 'the service ran');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual(await handles(), before);
    assert.deepEqual(await files(fixture.temporary), ['.keep']);
  });

/** Resolves when `done` holds or a reload failed, which the diagnostics record. */
async function reloaded(app, done) {
  while (!(await done())) {
    const failed = app.state().diagnostics.find(({ code }) => code === 'RELOAD_FAILED');
    assert.equal(failed, undefined, failed?.message);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

for (const kind of ['one portal', 'shared organization'])
  test(`a signal that aborts after the start of ${kind} stops no reload and no change of the deployment profile`, async (t) => {
    const { options, root, onCleanup } = await profileFixture(t);
    const group = kind === 'shared organization';
    const sibling = Object.entries(portal('2'));
    for (const [name, text] of group ? sibling : []) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), text);
    }
    const controller = new AbortController();
    const owner = await createSimulator({
      ...options,
      ...(group && { additionalPortals: [{ sourceDir: path.join(root, 'portal-2') }] }),
      watch: true,
      signal: controller.signal,
    });
    onCleanup(() => owner.close());
    controller.abort(REASON);
    const pages = [[owner, 'portal/web-pages/Home.webpage.yml']];
    if (group) pages.push([owner.additionalPortals[0], 'portal-2/web-pages/home/Home.webpage.yml']);
    for (const [app, page] of pages) {
      await app.reload();
      const file = path.join(root, page);
      await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('adx_name: Home', 'adx_name: Edited'));
      await reloaded(app, () => app.portal.pages[0].name === 'Edited');
    }
    const response = await fetch(new URL('/_sim/api/environment/profiles', owner.adminUrl), {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': owner.csrf },
      body: JSON.stringify({ profile: 'test' }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal(owner.portal.snippets.Greeting, 'Test');
  });

test('a signal that aborts after the start of a standalone runtime stops no reload', async (t) => {
  const { root, project } = await sources(t);
  const controller = new AbortController();
  const app = await createSimulator({ ...project, signal: controller.signal });
  ownedFixture(t).add(() => app.close());
  controller.abort(REASON);
  await app.reload();
  const known = () => 'x_added' in app.store.state.mappings.x_item.fieldMetadata;
  assert.equal(known(), false);
  const column = '<attribute PhysicalName="x_added"><Name>x_added</Name><Type>nvarchar</Type></attribute>';
  const added = ITEM_ENTITY.replace('</attributes>', `${column}</attributes>`);
  assert.notEqual(added, ITEM_ENTITY);
  await fs.writeFile(path.join(root, 'solution/Entities/x_item/Entity.xml'), added);
  await reloaded(app, known);
});

test('starts that share a signal leave no listener on it', async (t) => {
  const { root } = await sources(t);
  const { signal } = new AbortController();
  let listening = 0;
  const { addEventListener, removeEventListener } = signal;
  signal.addEventListener = (...args) => (listening++, addEventListener.apply(signal, args));
  signal.removeEventListener = (...args) => (listening--, removeEventListener.apply(signal, args));
  const start = (id) => createSimulator({ sourceDir: path.join(root, `portal-${id}`), watch: false, signal });
  const started = await Promise.all([start(1), start(2)]);
  for (const app of started) ownedFixture(t).add(() => app.close());
  await assert.rejects(createSimulator({ sourceDir: path.join(root, 'missing'), signal }));
  assert.equal(listening, 0);
});

test('aborting the start of a second portal closes the first one', async (t) => {
  const { root } = await sources(t);
  const before = await handles();
  const controller = new AbortController();
  let started = 0;
  const starting = createSimulator({
    sourceDir: path.join(root, 'portal-1'),
    additionalPortals: [{ sourceDir: path.join(root, 'portal-2') }],
    watch: false,
    signal: controller.signal,
    onStartup: ({ phase }) => phase === 'listener' && ++started === 2 && controller.abort(REASON),
  });
  await assert.rejects(starting, aborted);
  assert.equal(started, 2, 'the first portal was listening');
  assert.deepEqual(await handles(), before);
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
  controller.abort(REASON);
  const sim = await context.createSimulator({ watch: false });
  ownedFixture(t).add(() => sim.close());
  await assert.rejects(context.createSimulator({ watch: false, signal: controller.signal }), aborted);
});

test('preflight and importSolutionData reject when the signal aborts while they read', async (t) => {
  const { root } = await sources(t);
  const before = await handles();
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
  importing.abort(REASON);
  await assert.rejects(imported, aborted);
  assert.deepEqual(await handles(), before);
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
