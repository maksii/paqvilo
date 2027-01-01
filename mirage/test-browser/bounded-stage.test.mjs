// @test-kind contract: a stage that is ended takes the browsers it launched with it.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAlive } from '../../lense/process-identity.mjs';
import { runBoundedStage } from '../acceptance-api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { ACCEPTANCE_HANG_GUARD_MS, loopbackServer } from './shared-browser.mjs';

// One browser through Playwright, and the same program started detached. The second has no pipe to the stage, so it
// would stay open when only the stage itself is ended. Each opens a page that keeps a request open.
const STAGE = `
import { spawn } from 'node:child_process';
const [playwright, launching, origin, profile] = process.argv.slice(2);
const { chromium } = await import(playwright);
const { browserLaunchOptions } = await import(launching);
const unattended = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false };
const server = await chromium.launchServer({ ...browserLaunchOptions({ headless: true }), ...unattended });
const browser = await chromium.connect(server.wsEndpoint());
await (await browser.newPage()).goto(origin + '/page?playwright');
const { spawnfile, spawnargs } = server.process();
const own = /^(?:--remote-debugging-pipe|--user-data-dir|--no-startup-window|about:blank)/;
const args = spawnargs.slice(1).filter((arg) => !own.test(arg));
args.push('--remote-debugging-port=0', '--user-data-dir=' + profile, origin + '/page?detached');
const detached = spawn(spawnfile, args, { detached: true, stdio: 'ignore' });
await fetch(origin + '/started?' + new URLSearchParams({ pids: [server.process().pid, detached.pid] }));
await new Promise(() => {});
`;

/** A server for the stage; `running` resolves with the PIDs of both browsers and the end of their open requests. */
async function stagePortal(t) {
  const started = Promise.withResolvers();
  const held = { '?playwright': Promise.withResolvers(), '?detached': Promise.withResolvers() };
  const { origin } = await loopbackServer(t, (req, res) => {
    const { pathname, search, searchParams } = new URL(req.url, 'http://portal-fixture.invalid');
    if (pathname === '/page')
      return res
        .writeHead(200, { 'content-type': 'text/html' })
        .end("<script>fetch('/held' + location.search)</script>");
    if (pathname === '/held')
      return held[search].resolve({ closed: new Promise((resolve) => req.socket.once('close', resolve)) });
    if (pathname === '/started') started.resolve(searchParams.get('pids').split(',').map(Number));
    res.writeHead(204).end();
  });
  const running = async () => {
    const pids = await started.promise;
    const requests = await Promise.all(Object.values(held).map(({ promise }) => promise));
    return { pids, closed: Promise.all(requests.map(({ closed }) => closed)) };
  };
  return { origin, started: started.promise, running: running() };
}

test('an abort ends the browsers a stage launched, a detached one included', async (t) => {
  const fixture = ownedFixture(t);
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-stage-browser-'));
  fixture.remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const script = path.join(directory, 'stage.mjs');
  await fs.writeFile(script, STAGE);
  // Playwright keeps the profile and the artifacts of a browser it launches in the temporary directory and removes
  // them when that browser closes. The stage is ended instead, so its temporary directory is the fixture's.
  const temporary = path.join(directory, 'temporary');
  await fs.mkdir(temporary);
  const portal = await stagePortal(t);
  void portal.started.then((pids) =>
    fixture.add(() => {
      for (const pid of pids) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }),
  );
  const controller = new AbortController();
  const launching = new URL('../lib/browser-launch.mjs', import.meta.url).href;
  const stage = runBoundedStage({
    command: process.execPath,
    args: [script, import.meta.resolve('playwright-core'), launching, portal.origin, path.join(directory, 'profile')],
    timeoutMs: ACCEPTANCE_HANG_GUARD_MS,
    env: { ...process.env, TEMP: temporary, TMP: temporary, TMPDIR: temporary },
    signal: controller.signal,
  });
  const refused = assert.rejects(stage, { message: 'the run was cancelled' });
  const early = refused.then(() => assert.fail('the stage ended before the abort'));
  const { pids, closed } = await Promise.race([portal.running, early]);
  assert.deepEqual(pids.map(isAlive), [true, true]);
  controller.abort(new Error('the run was cancelled'));
  await refused;
  await closed;
  assert.deepEqual(pids.map(isAlive), [false, false], 'both browsers ended with the stage');
});
