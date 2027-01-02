// @test-kind security+contract: Setup can only control the current owned preview when profiles share a site and source path.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startSetupServer } from '../lense/setup/server.mjs';
import { miragePaths } from '../mirage/lib/source-state.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { alive, workspace } from './mirage-stop-workspace.mjs';

/** One site whose `linked` source profile is the checkout that its own source path names as well. */
async function sharedCheckout(t) {
  const work = await workspace(t);
  const repo = path.join(work.defaults, 'portal');
  const sourceRoot = path.join(work.directory, 'linked checkout');
  execFileSync('git', ['-c', 'core.hooksPath=', 'worktree', 'add', '-qb', 'preview', sourceRoot], {
    cwd: repo,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    windowsHide: true,
    stdio: 'pipe',
  });
  const config = path.join(work.directory, 'paqvilo.config.yml');
  const sample = {
    source: '.',
    environments: { test: 'https://preview.invalid' },
    sourceProfiles: { linked: { portal: { repo, branch: 'preview' } } },
    mirage: { port: 0 },
  };
  await fs.writeFile(config, JSON.stringify({ sourceRoot, sites: { sample } }));
  return { work, repo, target: ['--config', config, '--site', 'sample'] };
}

async function startPreviews({ work, target }) {
  const [ordinary, linked] = await Promise.all([
    work.start(target),
    work.start([...target, '--source-profile', 'linked']),
  ]);
  assert.notEqual(ordinary.pid, linked.pid);
  assert.equal(await fs.realpath(ordinary.sourceDir), await fs.realpath(linked.sourceDir));
  assert.notEqual(ordinary.stateFile, linked.stateFile);
  return { ordinary, linked };
}

async function setup(t, directory, project) {
  const server = await startSetupServer({ directory, project, processEnv: {} });
  ownedFixture(t).add(() => server.close());
  const request = async (route, payload, expected = 200) => {
    const response = await fetch(
      new URL('api/' + route, server.url),
      payload && {
        method: 'POST',
        headers: {
          Origin: new URL(server.url).origin,
          'Content-Type': 'application/json',
          'X-Paqvilo-Setup-CSRF': status.csrf,
        },
        body: JSON.stringify(payload),
      },
    );
    const result = await response.json();
    // Wait for a detached runner even on unexpected acceptance so the fixture owns all started runtimes at cleanup.
    if (response.status === 202) {
      const pid = result.operation.pid;
      for (;;) {
        const { operation, sessions } = await request('preview');
        if (operation?.pid === pid && operation.state !== 'running') {
          assert.equal(operation.state, 'done', operation.message ?? 'Preview operation must complete');
          assert.equal(
            response.status,
            expected,
            `Accepted ${payload.action} on PID ${payload.pid}, ${sessions.length} preview(s) remain`,
          );
          return result;
        }
        await delay(100, undefined, { signal: t.signal });
      }
    }
    assert.equal(response.status, expected, result.error?.message ?? route);
    return result;
  };
  let status = await request('status');
  return {
    sessions: async () => (await request('preview')).sessions,
    relay: async () => (await request('runtime/status?site=sample')).stateFile,
    noRelay: (pid) => request('runtime/status?site=sample' + (pid ? `&pid=${pid}` : ''), undefined, 404),
    choose: async (profile) => {
      status = await request('config', {
        layer: 'personal',
        revision: status.revision,
        sourceChoice: { site: 'sample', environment: 'test', profile },
      });
    },
    control: (action, pid, expected = 202) =>
      request('preview', { site: project ? null : 'sample', action, pid }, expected),
  };
}

// Match the PID sent by the Restart and Stop buttons, including sites without a source picker.
const selectedPid = (session) => (session.profileMismatch === false ? session.pid : undefined);

async function checkSelected(page, selected, sibling) {
  const sessions = await page.sessions();
  assert.deepEqual(
    sessions.filter((item) => !item.profileMismatch).map((item) => item.pid),
    [selected.pid],
  );
  assert.deepEqual(
    sessions.filter((item) => item.profileMismatch === true).map((item) => item.pid),
    [sibling.pid],
  );
  assert.equal(await page.relay(), selected.stateFile);
  await alive(sibling);
}

test('Setup rejects a stale preview and scopes restart, stop and the live relay to a single source profile', async (t) => {
  const checkout = await sharedCheckout(t);
  const { ordinary, linked } = await startPreviews(checkout);
  const page = await setup(t, checkout.work.directory);
  const initial = await page.sessions();
  const firstRelay = await page.relay();
  await page.choose('linked');
  await page.control('stop', ordinary.pid, 409);
  await page.control('stop', undefined, 409);
  assert.equal(firstRelay, ordinary.stateFile);
  assert.deepEqual(
    initial.filter((item) => !item.profileMismatch).map((item) => item.pid),
    [ordinary.pid],
  );
  await checkSelected(page, linked, ordinary);
  await page.noRelay(ordinary.pid);

  await page.control('restart', linked.pid);
  const next = (await page.sessions()).find((item) => item.sourceProfile === 'linked');
  assert.ok(next?.ready);
  assert.notEqual(next.pid, linked.pid);
  await checkSelected(page, { ...next, stateFile: linked.stateFile }, ordinary);

  await page.choose('');
  await checkSelected(page, ordinary, next);
  await page.control('stop', ordinary.pid);
  assert.deepEqual(
    (await page.sessions()).map((item) => item.pid),
    [next.pid],
  );
  await alive(next);
  await page.noRelay();
  await page.choose('linked');
  await page.control('stop', next.pid);
  assert.deepEqual(await page.sessions(), []);
});

// @test-kind contract: restarting a preview keeps its named services and listener options after selecting its source
test('Setup restart preserves the startup profile and Dataverse flags and refuses a removed profile before stopping', async (t) => {
  const { work, target } = await sharedCheckout(t);
  const config = path.join(work.directory, 'paqvilo.config.yml');
  const catalogue = JSON.parse(await fs.readFile(config, 'utf8'));
  const { mirage } = catalogue.sites.sample;
  mirage.companionServices = [{ name: 'worker', command: [process.execPath, 'must-not-start.mjs'] }];
  mirage.profiles = { 'no.workers': { companionServices: [] } };
  const save = () => fs.writeFile(config, JSON.stringify(catalogue));
  await save();
  const started = await work.start([
    ...target,
    '--source-profile',
    'linked',
    '--profile',
    'no.workers',
    '--dataverse-enabled',
    '--dataverse-port',
    '0',
  ]);
  const page = await setup(t, work.directory);
  await page.choose('linked');
  await page.control('restart', started.pid);
  const [next] = await page.sessions();
  assert.ok(next?.ready);
  assert.notEqual(next.pid, started.pid);
  assert.equal(next.sourceProfile, 'linked');
  const status = await (await fetch(new URL('/_setup/api/status', next.adminUrl))).json();
  assert.match(status.runtime.restartCommand, /--profile no\.workers --dataverse-enabled --dataverse-port 0/);
  delete mirage.profiles['no.workers'];
  await save();
  await page.control('restart', next.pid, 409);
  await alive(next);
  await page.control('stop', next.pid);
  assert.deepEqual(await page.sessions(), []);
});

// @test-kind contract: a project and a site without source profiles both use their normal stop and keep listener flags
for (const kind of ['project', 'catalogue'])
  test('Setup restarts a ' + kind + ' with its explicit Dataverse port and no source profile', async (t) => {
    const { directory, defaults, start } = await workspace(t);
    const project = kind === 'project' ? path.join(directory, 'api.project.json') : undefined;
    const site = { source: 'portal', environments: { test: 'https://preview.invalid' }, mirage: { port: 0 } };
    const settings = project
      ? { version: 2, runtime: { kind: 'dataverse-api' }, solutions: [], port: 0 }
      : { sourceRoot: defaults, sites: { sample: site } };
    const config = project ?? path.join(directory, 'paqvilo.config.yml');
    await fs.writeFile(config, JSON.stringify(settings));
    const args = project ? ['--project', project] : ['--config', config, '--site', 'sample'];
    const started = await start([...args, '--dataverse-port', '0']);
    const page = await setup(t, directory, project);
    const [before] = await page.sessions();
    await page.control('restart', selectedPid(before));
    const [next] = await page.sessions();
    assert.ok(next?.ready);
    assert.notEqual(next.pid, started.pid);
    const status = await (await fetch(new URL('/_setup/api/status', next.adminUrl))).json();
    assert.match(status.runtime.restartCommand, /--dataverse-port 0/);
    assert.doesNotMatch(status.runtime.restartCommand, /--source-profile/);
    await page.control('stop', selectedPid(next));
    assert.deepEqual(await page.sessions(), []);
  });

// @test-kind contract: a preview that recorded no launch flags is never restarted with guessed ones
for (const kind of ['project', 'catalogue'])
  test(`Setup refuses to restart a ${kind} preview without recorded flags and names the way on`, async (t) => {
    const { directory, defaults, start } = await workspace(t);
    const project = kind === 'project' ? path.join(directory, 'api.project.json') : undefined;
    const site = { source: 'portal', environments: { test: 'https://preview.invalid' }, mirage: { port: 0 } };
    const config = project ?? path.join(directory, 'paqvilo.config.yml');
    const settings = project
      ? { version: 2, runtime: { kind: 'dataverse-api' }, solutions: [], port: 0 }
      : { sourceRoot: defaults, sites: { sample: site } };
    await fs.writeFile(config, JSON.stringify(settings));
    const started = await start(project ? ['--project', project] : ['--config', config, '--site', 'sample']);
    const { ownershipFile } = miragePaths(null, project ? { project } : { config });
    const records = JSON.parse(await fs.readFile(ownershipFile, 'utf8'));
    for (const entry of records.sessions) delete entry.setupLaunchFlags;
    await fs.writeFile(ownershipFile, JSON.stringify(records));
    const page = await setup(t, directory, project);
    const [before] = await page.sessions();
    const { error } = await page.control('restart', selectedPid(before), 409);
    assert.match(error.message, /did not record the options it was started with.*Use Stop, then Start, once\./);
    await alive(started);
    await page.control('stop', selectedPid(before));
    assert.deepEqual(await page.sessions(), []);
  });

// @test-kind contract: a site selected from a multi-portal catalogue can restart without launching its siblings
test('Setup restart keeps --portals selected without a profile or listener override', async (t) => {
  const { directory, defaults, alternate, start } = await workspace(t);
  const config = path.join(directory, 'paqvilo.config.yml');
  const site = (root) => ({
    source: path.join(root, 'portal'),
    environments: { test: 'https://preview.invalid' },
    mirage: { port: 0 },
  });
  const sites = { sample: site(defaults), other: site(alternate) };
  await fs.writeFile(config, JSON.stringify({ portals: 'all', sites }));
  const started = await start(['--config', config, '--site', 'sample', '--portals', 'selected']);
  const page = await setup(t, directory);
  const [before] = await page.sessions();
  assert.equal(before.setupLaunchFlags.launchPortals, 'selected');
  await page.control('restart', selectedPid(before));
  const sessions = await page.sessions();
  assert.deepEqual(
    sessions.map((item) => item.site),
    ['sample'],
  );
  const [next] = sessions;
  assert.notEqual(next.pid, started.pid);
  assert.equal(next.setupLaunchFlags.launchPortals, 'selected');
  await page.control('stop', selectedPid(next));
  assert.deepEqual(await page.sessions(), []);
});

test('Setup does not attach a preview with an explicit alternate source by its profile name alone', async (t) => {
  const { work, repo, target } = await sharedCheckout(t);
  const override = ['--source', repo, '--source-profile', 'linked'];
  const other = await work.start([...target, ...override]);
  const page = await setup(t, work.directory);
  await page.choose('linked');
  await page.noRelay();
  await page.control('stop', other.pid, 409);
  await alive(other);
  const stopped = await work.run(['mirage', 'stop', ...target, ...override, '--json']);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.deepEqual(
    JSON.parse(stopped.stdout).stopped.map((item) => item.pid),
    [other.pid],
  );
});

test('a stop during a start also ends the preview that the start has just finished, and no earlier one', async (t) => {
  const checkout = await sharedCheckout(t);
  const { ordinary, linked } = await startPreviews(checkout);
  const { directory } = checkout.work;
  const page = await setup(t, directory);
  await page.sessions();
  // The runner of that start has gone; its number now belongs to a program that must be left alone.
  const program = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  ownedFixture(t).add(() => program.kill());
  const file = path.join(directory, '.paqvilo', 'setup', 'preview-operation.json');
  const starting = (began) =>
    fs.mkdir(path.dirname(file), { recursive: true }).then(() =>
      fs.writeFile(
        file,
        JSON.stringify({
          action: 'start',
          site: 'sample',
          state: 'running',
          step: 'start',
          pid: program.pid,
          process: `token:${'0'.repeat(32)}`,
          began,
          at: new Date().toISOString(),
        }),
      ),
    );
  await starting(new Date().toISOString());
  await page.control('stop');
  await alive(ordinary);
  await starting(new Date(0).toISOString());
  await page.control('stop');
  assert.deepEqual(
    (await page.sessions()).map((item) => item.pid),
    [linked.pid],
  );
  assert.equal(program.exitCode ?? program.signalCode, null);
});
