// @test-kind contract: a shutdown request that arrives while a runtime starts ends the start and what it launched.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import { createSimulator } from '../mirage/api.mjs';
import { parseSetting } from '../mirage/lib/config-keys.mjs';
import { registerRuntimeShutdown, shutdownRequest } from '../mirage/lib/runtime-shutdown.mjs';
import { isAlive } from '../lense/process-identity.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { workspace } from './mirage-stop-workspace.mjs';

// Tells the test which runtime is starting and never answers a readiness request. The test asks that runtime to shut
// down: the shutdown ends this service, at any moment after the runtime accepted it, so the service could not reliably
// report the answer.
const service = `
const { MIRAGE_ORIGIN: origin, MIRAGE_CSRF: csrf } = process.env;
setInterval(() => {}, 1000);
await fetch(process.argv[2], { method: 'POST', body: JSON.stringify({ pid: process.pid, origin, csrf }) });
`;
const STOPPED = /Mirage was asked to stop while it was starting\./;

/** Asks each runtime a service reports to shut down. `asked()` gives the service and the answer of the oldest request. */
async function shutdownDesk(t) {
  const requests = [];
  // The service gets no answer: what it would do with one plays no part.
  const server = http.createServer(async (request) => {
    const { pid, origin, csrf } = await json(request);
    const answer = fetch(origin + '/_sim/api/shutdown', { method: 'POST', headers: { 'x-sim-csrf': csrf } });
    requests.push(answer.then(({ status }) => ({ pid, status })));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return { url: `http://127.0.0.1:${server.address().port}/`, asked: () => requests.shift() };
}

async function fixture(t) {
  const { directory, defaults, run } = await workspace(t);
  const { url, asked } = await shutdownDesk(t);
  await fs.writeFile(path.join(directory, 'service.mjs'), service);
  await fs.mkdir(path.join(directory, 'solution/Other'), { recursive: true });
  await fs.writeFile(
    path.join(directory, 'solution/Other/Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName></SolutionManifest></ImportExportXml>',
  );
  const second = path.join(directory, 'second');
  await fs.mkdir(second);
  await fs.writeFile(path.join(second, 'website.yml'), 'adx_websiteid: second\nadx_name: Second\n');
  const worker = { name: 'worker', command: [process.execPath, 'service.mjs', url], port: 0 };
  return { directory, sourceDir: path.join(defaults, 'portal'), second, run, worker, asked, defaults };
}

for (const host of ['standalone', 'Power Pages', 'shared organization'])
  test(`a shutdown request during the start ends the start of a ${host} runtime`, async (t) => {
    const { directory, sourceDir, second, worker, asked } = await fixture(t);
    const companionServices = parseSetting('companionServices', [worker], { base: directory });
    const portal = { sourceDir, startupProfile: { name: 'work', datasets: [], companionServices } };
    const options = {
      standalone: {
        runtime: { kind: 'dataverse-api' },
        solutionRoots: [path.join(directory, 'solution')],
        companionServices,
      },
      'Power Pages': portal,
      'shared organization': { ...portal, additionalPortals: [{ sourceDir: second, port: 0 }] },
    }[host];
    // With and without an owner that wants to stop the runtime itself, which it cannot do before it has it.
    for (const onShutdown of [undefined, () => {}]) {
      const stateFile = path.join(directory, 'state.json');
      await assert.rejects(
        createSimulator({
          ...options,
          projectRoot: directory,
          stateFile,
          stateDir: directory,
          port: 0,
          watch: false,
          onShutdown,
        }),
        STOPPED,
      );
      const { pid, status } = await asked();
      assert.equal(status, 202);
      assert.equal(isAlive(pid), false, 'the service was ended');
    }
  });

test('mirage serve ends when it is asked to stop while its companion services start', async (t) => {
  const { directory, defaults, run, worker, asked } = await fixture(t);
  const config = path.join(directory, 'catalogue.json');
  const mirage = { port: 0, profiles: { work: { companionServices: [worker] } } };
  const sites = { portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage } };
  await fs.writeFile(config, JSON.stringify({ sourceRoot: defaults, sites }));
  const result = await run(['mirage', 'serve', '--config', config, '--site', 'portal', '--profile', 'work']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, STOPPED);
  assert.equal(isAlive((await asked()).pid), false);
});

test('a request between the start and the registration of the runtime is answered by the registration', async (t) => {
  const directory = (await fixture(t)).directory;
  const discovery = path.join(directory, 'session.json');
  await fs.writeFile(discovery, '{}');
  const request = shutdownRequest();
  request.throwIfAsked();
  let closed = 0;
  request.onShutdown();
  assert.throws(() => request.throwIfAsked(), STOPPED);
  const { stop } = registerRuntimeShutdown({ close: async () => void closed++, discovery, request, input: null });
  await stop();
  assert.equal(closed, 1);
  await assert.rejects(fs.access(discovery), { code: 'ENOENT' });
});
