// @test-kind contract: Mirage catalogue ownership records preserve all concurrent process identities
// mirage init/start/status/stop for every catalogue site (portals=all): one project and one
// runtime per site.
//
// The lifecycle commands run in this process against runtime doubles (test/helpers/mirage-in-process.mjs): how many
// runtimes a command starts, on which ports, what it reports and which it stops is decided inside the command. What a
// real portal runtime publishes and reports is test/mirage-process-boundary.test.mjs.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createFixture, tempDirSync, withoutToolkitEnvironment } from './fixture.mjs';
import { codeAppRuntimeOrigin, mirageStartUrl, severalPortals } from '../lense/commands/mirage.mjs';
import { catalogueRoot } from '../lense/config.mjs';
import { catalogueStateFile } from '../mirage/lib/source-state.mjs';
import { adminServes } from '../mirage/lib/admin-origin.mjs';
import { devStartUrl } from '../lense/commands/dev.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { runtimeHost, runMirage } from './helpers/mirage-in-process.mjs';

const cli = fileURLToPath(new URL('../lense/cli.mjs', import.meta.url));
const ENHANCED = fs.realpathSync.native(fileURLToPath(new URL('../test-browser/fixtures/enhanced/', import.meta.url)));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_') && !key.startsWith('GIT_')),
);
/** The Mirage lifecycle commands of one test, run in this process against the test's own runtime doubles. */
function lifecycle(t) {
  const host = runtimeHost(t);
  return { host, run: (...args) => runMirage(args, { host }) };
}
/**
 * Runs a toolkit command as a process of its own, from an empty folder of its own (never the checkout, whose notes
 * every test process would share); nothing limits how long it may take.
 */
function runCli(...args) {
  return withProcessSlot(async () => {
    const cwd = tempDirSync('paqvilo-portals-cwd-');
    try {
      return await new Promise((resolve) => {
        execFile(
          process.execPath,
          [cli, ...args],
          { cwd, env, encoding: 'utf8', windowsHide: true },
          (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }),
        );
      });
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}
const json = (result) => JSON.parse(result.stdout);
/** The arguments after `mirage stop` of a readable single-line stop hint whose arguments need no quoting. */
function readableStopArguments(hint) {
  assert.doesNotMatch(hint, /^node -e |[\r\n']/, hint);
  const at = hint.indexOf(' mirage stop ');
  assert.ok(at > 0, hint);
  // Windows paths are in double quotes, which every Windows shell reads alike.
  const words = hint.slice(at + ' mirage stop '.length).match(/"[^"]*"|\S+/g);
  return words.map((word) => word.replaceAll('"', ''));
}

/**
 * A fixture portal in a folder of its own. Solution discovery looks at the sibling folders of the
 * portal's Git repository; a repository directly in the temporary folder would discover other
 * tests' temporary Solution folders (which can disappear while this test runs).
 */
function isolatedFixture() {
  const fixture = createFixture();
  const container = tempDirSync('paqvilo-portals-');
  const dir = path.join(container, 'portal');
  fs.cpSync(fixture.dir, dir, { recursive: true });
  fixture.cleanup();
  return {
    dir,
    cleanup: () => fs.rmSync(container, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

test('portals=all reaches every catalogue site for dev and start; init and stop with --site stay with that site', () => {
  const all = { portals: 'all' };
  assert.equal(severalPortals(all, {}, 'dev'), true);
  assert.equal(severalPortals(all, { site: 'sample' }, 'dev'), true, '--site picks the first portal');
  assert.equal(severalPortals(all, { site: 'sample' }, 'start'), true);
  assert.equal(severalPortals(all, { site: 'sample' }, 'init'), false);
  assert.equal(severalPortals(all, { site: 'sample' }, 'stop'), false);
  assert.equal(severalPortals(all, {}, 'stop'), true);
  assert.equal(severalPortals(all, { portals: 'selected' }, 'dev'), false);
  assert.equal(severalPortals({ portals: 'selected' }, { portals: 'all', site: 'sample' }, 'stop'), true);
  assert.equal(severalPortals(all, {}, 'inspect'), false);
  assert.equal(severalPortals(all, {}, 'status'), false);
});

// The classic source of every portals=all catalogue below, and the project files that `mirage init` wrote for the
// first of them. The commands of these tests only read the source, and what they write (runtime records, state) lies
// beside the catalogue file, so each catalogue keeps a folder of its own and they share the source.
let initialised = null;
after(() => initialised?.classic.cleanup());

// A portals=all catalogue of two sites, each with its project file. Each test below starts at most one group of
// runtimes, so the per-test limit covers a bounded number of CLI processes.
//
// `mirage init` runs for the first catalogue of the file. A project file names its source relative to itself, or
// absolute on another drive, so for the same sources init writes the same bytes into every folder that has the same
// parent: later catalogues get those bytes, and a folder with another parent gets an init of its own.
async function allPortalsCatalogue(t) {
  const { host, run } = lifecycle(t);
  const classic = initialised?.classic ?? isolatedFixture();
  const work = tempDirSync('paqvilo-mirage-portals-');
  // Removed after the runtimes the test started have been ended; the source too, unless later catalogues share it.
  let shared = classic === initialised?.classic;
  ownedFixture(t).remove(() => {
    if (!shared) classic.cleanup();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const config = path.join(work, 'paqvilo.config.yml');
  const project = (site) => path.join(work, `${site}.project.yml`);
  fs.writeFileSync(
    config,
    JSON.stringify(
      {
        defaultSite: 'classic',
        portals: 'all',
        sites: {
          classic: {
            source: classic.dir,
            defaultEnv: 'dev',
            environments: { dev: 'https://classic.example.com' },
            mirage: { port: 0, project: project('classic') },
          },
          enhanced: {
            source: ENHANCED,
            defaultEnv: 'dev',
            environments: { dev: 'https://enhanced.example.com' },
            mirage: { port: 0, project: project('enhanced') },
          },
        },
      },
      null,
      2,
    ),
  );
  if (initialised?.parent === path.dirname(work)) {
    for (const [site, written] of Object.entries(initialised.projects)) fs.writeFileSync(project(site), written);
    return { work, config, host, run };
  }
  const init = await run('mirage', 'init', '--config', config, '--json');
  assert.equal(init.status, 0, init.stdout + init.stderr);
  assert.deepEqual(
    json(init).projects.map((item) => [item.site, item.file]),
    [
      ['classic', project('classic')],
      ['enhanced', project('enhanced')],
    ],
  );
  assert.ok(fs.existsSync(project('classic')) && fs.existsSync(project('enhanced')));
  if (!initialised) {
    const projects = Object.fromEntries(['classic', 'enhanced'].map((site) => [site, fs.readFileSync(project(site))]));
    initialised = { classic, parent: path.dirname(work), projects };
    shared = true;
  }
  return { work, config, host, run };
}

test('mirage with portals=all refuses misplaced options and shared ports without starting anything', async (t) => {
  const { work, config, host, run } = await allPortalsCatalogue(t);
  // A catalogue that puts two sites on one port is refused before anything starts.
  const clash = path.join(work, 'clash.config.yml');
  const catalogue = JSON.parse(fs.readFileSync(config, 'utf8'));
  catalogue.sites.classic.mirage.port = 18797;
  catalogue.sites.enhanced.mirage.port = 18797;
  fs.writeFileSync(clash, JSON.stringify(catalogue));
  const [reinit, conflict, misplaced, ...refusals] = await Promise.all([
    run('mirage', 'init', '--config', config, '--site', 'classic', '--json'),
    run('mirage', 'start', '--config', config, '--portal', 'classic', '--json'),
    run('mirage', 'status', '--config', config, '--allow-live-writes', '--json'),
    run('mirage', 'start', '--config', clash, '--json'),
    run('mirage', 'start', '--config', clash, '--port', '018797', '--json'),
  ]);
  // With --site, init stays with that site (and refuses to overwrite silently).
  assert.match(json(reinit).error.message, /already exists/);

  // --port, --state, --preset and --solution-root apply to the selected site; options that name
  // one runtime of a project, or one source, do not fit several catalogue portals.
  assert.equal(conflict.status, 1);
  assert.match(
    json(conflict).error.message,
    /--portal applies to a single runtime\. \(--profile, --dataverse-enabled, --dataverse-port, --port, --state, --preset, --preset-mode, --refresh-dataset, --refresh-rules, --solution-root apply to the selected site\.\)/,
  );
  assert.equal(misplaced.status, 1);
  assert.match(json(misplaced).error.message, /--allow-live-writes applies only to mirage dev and start/);

  for (const refused of refusals) {
    assert.equal(refused.status, 1);
    assert.match(json(refused).error.message, /Each Mirage needs its own port \(port 18797: classic, enhanced\)/);
  }
  // The refusals changed nothing: no runtime was started, and none of either catalogue is left to stop.
  assert.deepEqual(host.launches, []);
  for (const file of [config, clash]) {
    const stopped = await run('mirage', 'stop', '--config', file, '--json');
    assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
    assert.deepEqual(json(stopped).stopped, []);
  }
});

test('mirage with portals=all starts one runtime per site, labels them in status and stops them together', async (t) => {
  const { config, host, run } = await allPortalsCatalogue(t);
  let started = null,
    passed = false;
  try {
    started = await run('mirage', 'start', '--config', config, '--startup-timeout', '120000', '--json');
    assert.equal(started.status, 0, started.stdout + started.stderr);
    const portals = json(started).portals;
    assert.deepEqual(
      portals.map((item) => item.site),
      ['classic', 'enhanced'],
    );
    assert.ok(portals.every((item) => item.started && /^http:\/\/127\.0\.0\.1:\d+$/.test(item.url)));
    for (const item of portals) {
      // The printed administration address is the one the runtime reports (a real runtime reports its own admin
      // port: test/mirage-process-boundary.test.mjs).
      const reported = await (await fetch(new URL('/_sim/api/status', item.url))).json();
      assert.equal(item.adminUrl, reported.adminUrl);
    }
    assert.equal(host.launches.length, 2, 'one runtime per site');
    assert.notEqual(portals[0].url, portals[1].url);

    // Status only reads the runtimes; starting again reuses both.
    const [listing, repeated] = await Promise.all([
      run('mirage', 'status', '--config', config, '--json'),
      run('mirage', 'start', '--config', config, '--json'),
    ]);
    assert.equal(host.launches.length, 2, 'starting again starts nothing');
    const status = json(listing).sessions;
    for (const item of portals) {
      const listed = status.find((session) => session.pid === item.pid);
      assert.ok(listed, `status lists ${item.site}`);
      assert.deepEqual([listed.site, listed.ready, listed.owned], [item.site, true, true]);
    }
    assert.deepEqual(
      json(repeated).portals.map((item) => [item.pid, item.started]),
      portals.map((item) => [item.pid, false]),
    );
    passed = true;
  } finally {
    const stopped = await run('mirage', 'stop', '--config', config, '--json');
    // After a failure the stop still runs, but its checks must not replace the failure that ended the test.
    if (passed) {
      assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
      const report = json(stopped);
      assert.deepEqual(
        report.stopped.map((item) => item.pid).sort(),
        json(started)
          .portals.map((item) => item.pid)
          .sort(),
      );
      assert.equal(report.remaining.length, 0);
    }
  }
});

// @test-kind contract: a start of one site that launches every catalogue portal prints one readable stop for them all
test('mirage start of one site with portals=all prints one readable stop command that stops every started portal', async (t) => {
  const { config, run } = await allPortalsCatalogue(t);
  const started = await run('mirage', 'start', '--config', config, '--site', 'classic', '--json');
  let printed = null,
    passed = false;
  try {
    assert.equal(started.status, 0, started.stdout + started.stderr);
    printed = readableStopArguments(json(started).stop);
    assert.deepEqual(printed.slice(-4), ['--site', 'classic', '--portals', 'all']);
    assert.deepEqual(printed.slice(0, 2), ['--config', config]);
    passed = true;
  } finally {
    const stopped = await run('mirage', 'stop', ...(printed ?? ['--config', config]), '--json');
    // After a failure the stop still runs, but its checks must not replace the failure that ended the test.
    if (passed) {
      assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
      assert.deepEqual(
        json(stopped)
          .stopped.map((item) => item.pid)
          .sort(),
        json(started)
          .portals.map((item) => item.pid)
          .sort(),
      );
    }
  }
  assert.equal(json(started).portals.length, 2);
});

// @test-kind tooling: the runtime doubles of a test are a process table of its own, so no command run against another table may reach their records
test('the in-process commands of one process table leave the records of the runtimes of another alone', async (t) => {
  const mine = await allPortalsCatalogue(t);
  const other = await allPortalsCatalogue(t);
  const started = await mine.run('mirage', 'start', '--config', mine.config, '--json');
  let passed = false;
  try {
    assert.equal(started.status, 0, started.stdout + started.stderr);
    // The other table runs none of these PIDs: a command of its own that read their records would take the runtimes
    // for exited and remove the records, as the commands of another test process did through the notes of a shared
    // working directory.
    const listing = await other.run('mirage', 'status', '--config', other.config, '--json');
    assert.equal(listing.status, 0, listing.stdout + listing.stderr);
    assert.deepEqual(json(listing).sessions, []);
    const cleared = await other.run('mirage', 'stop', '--config', other.config, '--json');
    assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr);
    const repeated = await mine.run('mirage', 'start', '--config', mine.config, '--json');
    assert.equal(repeated.status, 0, repeated.stdout + repeated.stderr);
    assert.deepEqual(
      json(repeated).portals.map((item) => [item.pid, item.started]),
      json(started).portals.map((item) => [item.pid, false]),
      'the runtimes are still recorded and are reused',
    );
    passed = true;
  } finally {
    const stopped = await mine.run('mirage', 'stop', '--config', mine.config, '--json');
    // After a failure the stop still runs, but its checks must not replace the failure that ended the test.
    if (passed) {
      assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
      assert.deepEqual(
        json(stopped)
          .stopped.map((item) => item.pid)
          .sort(),
        json(started)
          .portals.map((item) => item.pid)
          .sort(),
      );
    }
  }
});

test('the dev selection offers one local target per running Mirage first, the selected site opening first, then the live targets', async (t) => {
  withoutToolkitEnvironment(t);
  const { loadConfig } = await import('../lense/config.mjs');
  const { portalSelection } = await import('../lense/commands/mirage.mjs');
  const classic = isolatedFixture();
  const work = tempDirSync('paqvilo-portal-selection-');
  try {
    const config = path.join(work, 'paqvilo.config.yml');
    fs.writeFileSync(
      config,
      JSON.stringify(
        {
          defaultSite: 'classic',
          portals: 'all',
          sites: {
            classic: {
              source: classic.dir,
              defaultEnv: 'dev',
              environments: { dev: 'https://classic-dev.example.com', test: 'https://classic-test.example.com' },
            },
            enhanced: {
              source: ENHANCED,
              defaultEnv: 'dev',
              environments: { dev: 'https://enhanced-dev.example.com' },
            },
          },
        },
        null,
        2,
      ),
    );
    const site = (name) => loadConfig({ config, site: name }, {});
    const running = [
      {
        cfg: await site('classic'),
        session: {
          url: 'http://127.0.0.1:18781',
          sourceDir: classic.dir,
          launch: { solutionRoots: [] },
          pid: 1,
          started: true,
        },
      },
      {
        cfg: await site('enhanced'),
        session: {
          url: 'http://127.0.0.1:18782',
          sourceDir: ENHANCED,
          launch: { solutionRoots: [] },
          pid: 2,
          started: false,
        },
      },
    ];
    const { selection, live, note } = await portalSelection(await site('enhanced'), { config }, running);
    assert.equal(note, null);
    assert.equal(live, 3);
    assert.deepEqual(
      selection.targets.map((target) => [target.siteName, target.envName, target.origin, Boolean(target.mirage)]),
      [
        ['classic Mirage', 'local', 'http://127.0.0.1:18781', true],
        ['enhanced Mirage', 'local', 'http://127.0.0.1:18782', true],
        ['classic', 'dev', 'https://classic-dev.example.com', false],
        ['classic', 'test', 'https://classic-test.example.com', false],
        ['enhanced', 'dev', 'https://enhanced-dev.example.com', false],
      ],
    );
    assert.equal(selection.initial, selection.targets[1], 'the selected site opens first');
    const { browserProfileInfo } = await import('../lense/browser-profile.mjs');
    assert.equal(browserProfileInfo(selection.initial).name, 'mirage', 'local Mirages use their own browser profile');
    assert.equal(browserProfileInfo(selection.targets[2]).name, 'catalogue');
    assert.deepEqual(selection.initial.mirageSourceRoots, [ENHANCED]);
    assert.equal(selection.initial.mirageSession.adminUrl, 'http://127.0.0.1:18782/_sim/');
  } finally {
    classic.cleanup();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('doctor --all warns when catalogue sites share a Mirage port', async () => {
  const classic = isolatedFixture();
  const work = tempDirSync('paqvilo-portal-doctor-');
  try {
    const config = path.join(work, 'paqvilo.config.yml');
    fs.writeFileSync(
      config,
      JSON.stringify(
        {
          defaultSite: 'classic',
          defaults: { mirage: { port: 18799 } },
          sites: {
            classic: { source: classic.dir, environments: { dev: 'https://classic.example.com' } },
            enhanced: {
              source: ENHANCED,
              environments: { dev: 'https://enhanced.example.com' },
              mirage: { port: 18798 },
            },
            other: { source: classic.dir, environments: { dev: 'https://other.example.com' } },
          },
        },
        null,
        2,
      ),
    );
    const report = JSON.parse((await runCli('doctor', '--config', config, '--all', '--json')).stdout);
    const warnings = (site) =>
      report.reports
        .find((item) => item.site === site)
        .mirage.warnings.filter((warning) => warning.includes('distinct port'));
    assert.match(warnings('classic')[0], /Mirage port 18799 is also configured for other/);
    assert.match(warnings('other')[0], /Mirage port 18799 is also configured for classic/);
    assert.deepEqual(warnings('enhanced'), []);
  } finally {
    classic.cleanup();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// A catalogue site and a project of two portals. Each test below starts at most one group of runtimes.
function severalPortalProject(t) {
  const { host, run } = lifecycle(t);
  const classic = isolatedFixture();
  const work = tempDirSync('paqvilo-mirage-project-');
  // Removed after the runtimes the test started have been ended.
  ownedFixture(t).remove(() => {
    classic.cleanup();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const config = path.join(work, 'paqvilo.config.yml');
  const projectFile = path.join(work, 'workspace.project.json');
  fs.writeFileSync(
    config,
    JSON.stringify(
      {
        defaultSite: 'classic',
        sites: { classic: { source: classic.dir, environments: { dev: 'https://classic.example.com' } } },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    projectFile,
    JSON.stringify(
      {
        version: 1,
        defaultPortal: 'enhanced',
        portals: [
          { id: 'classic', path: classic.dir },
          { id: 'enhanced', path: ENHANCED },
        ],
        solutions: [],
        references: [],
      },
      null,
      2,
    ),
  );
  return { work, config, projectFile, host, run };
}

test('a project with several portals refuses one state file and invalid port ranges without starting any portal', async (t) => {
  const { work, config, projectFile, host, run } = severalPortalProject(t);
  const ports = ['', ' ', '-1', '0x1000', '1e3', '65536', '65535'];
  const [state, ...invalid] = await Promise.all([
    run(
      'mirage',
      'start',
      '--config',
      config,
      '--project',
      projectFile,
      '--state',
      path.join(work, 'one.json'),
      '--json',
    ),
    ...ports.map((port) =>
      run('mirage', 'start', '--config', config, '--project', projectFile, `--port=${port}`, '--json'),
    ),
  ]);
  assert.match(json(state).error.message, /keeps a state file per portal/);
  ports.forEach((port, index) => {
    assert.equal(invalid[index].status, 1, invalid[index].stdout + invalid[index].stderr);
    assert.match(
      json(invalid[index]).error.message,
      port === '65535' ? /exceeds the available port range/ : /--port must be an integer/,
      `--port=${port}`,
    );
  });
  assert.deepEqual(host.launches, [], 'invalid project range must not start any portal');
  assert.deepEqual(
    json(await run('mirage', 'status', '--config', config, '--json')).sessions,
    [],
    'invalid project range must not start any portal',
  );
});

test('a project with several portals starts one runtime per portal on consecutive ports and stops them together', async (t) => {
  const { config, projectFile, host, run } = severalPortalProject(t);
  let started = null,
    passed = false;
  try {
    started = await run(
      'mirage',
      'start',
      '--config',
      config,
      '--project',
      projectFile,
      '--port',
      '0',
      '--startup-timeout',
      '120000',
      '--json',
    );
    assert.equal(started.status, 0, started.stdout + started.stderr);
    const portals = json(started).portals;
    assert.deepEqual(
      portals.map((item) => item.site),
      ['classic', 'enhanced'],
    );
    assert.ok(portals.every((item) => item.started && item.url));
    // Each portal's runtime is asked for the port the project start plans for it: any free port here.
    assert.deepEqual(host.launches.map((runtime) => [runtime.values.portal, runtime.values.port]).sort(), [
      ['classic', '0'],
      ['enhanced', '0'],
    ]);
    // The project selection without --portal selects both runtimes: one readable command stops them (finally below).
    const shared = readableStopArguments(json(started).stop);
    assert.deepEqual(shared.slice(-2), ['--project', projectFile]);
    assert.equal(shared.includes('--portal'), false);
    // status selects as stop does: the project's runtimes with the selectors that started them.
    const status = json(await run('mirage', 'status', '--config', config, '--project', projectFile, '--json')).sessions;
    assert.deepEqual(
      portals.map((item) => status.find((session) => session.pid === item.pid)?.portal),
      ['classic', 'enhanced'],
    );
    // The catalogue site alone selects the runtime serving its source; the other is reported outside the selection.
    const site = json(await run('mirage', 'status', '--config', config, '--json'));
    const enhanced = portals.find((item) => item.site === 'enhanced').pid;
    assert.equal(
      site.sessions.some((session) => session.pid === enhanced),
      false,
    );
    assert.match(site.others.find((other) => other.pid === enhanced).status, /mirage status --project /);
    passed = true;
  } finally {
    // The printed command when it is readable (asserted above); a failed assertion still stops by the selectors.
    let printed = null;
    try {
      printed = readableStopArguments(json(started).stop);
    } catch {
      /* not started, or not readable */
    }
    const stopped = await run(
      'mirage',
      'stop',
      ...(printed ?? ['--config', config, '--project', projectFile]),
      '--json',
    );
    // After a failure the stop still runs, but its checks must not replace the failure that ended the test.
    if (passed) {
      assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
      assert.deepEqual(
        json(stopped)
          .stopped.map((item) => item.pid)
          .sort(),
        json(started)
          .portals.map((item) => item.pid)
          .sort(),
      );
    }
  }
});

test('Mirage ownership records survive concurrent updates from several toolkit processes', async () => {
  const work = tempDirSync('paqvilo-ownership-');
  try {
    const ownershipFile = path.join(work, 'mirage', 'sessions.json');
    const module = new URL('../lense/commands/mirage.mjs', import.meta.url).href;
    const writer = (index) =>
      new Promise((resolve, reject) => {
        const code = [
          `const { updateOwnedSessions } = await import(${JSON.stringify(module)});`,
          `const paths = { ownershipFile: ${JSON.stringify(ownershipFile)} };`,
          `await Promise.all(Array.from({ length: 25 }, (_, i) => updateOwnedSessions(paths, (sessions) => [...sessions, { pid: ${index * 1000} + i, startedAt: 'test' }])));`,
        ].join('\n');
        const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('close', (status) => (status === 0 ? resolve() : reject(new Error(stderr))));
      });
    await Promise.all([1, 2, 3, 4].map(writer));
    const sessions = JSON.parse(fs.readFileSync(ownershipFile, 'utf8')).sessions;
    assert.equal(sessions.length, 100, "no process lost another process's records");
    assert.equal(new Set(sessions.map((item) => item.pid)).size, 100);
    assert.deepEqual(
      sessions.map((item) => item.pid).sort((left, right) => left - right),
      [1, 2, 3, 4].flatMap((block) => Array.from({ length: 25 }, (_, index) => block * 1000 + index)),
    );
    assert.equal(fs.existsSync(`${ownershipFile}.lock`), false, 'the lock is released');
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('every Mirage started from the catalogue reads the catalogue file and checkout this command resolved', async () => {
  const { catalogueStartPlans, cliArgs } = await import('../lense/commands/mirage.mjs');
  const site = (name) => ({
    siteName: name,
    envName: 'dev',
    sourceDir: path.join(os.tmpdir(), name),
    origin: `https://${name}.example.com`,
    mirageConfig: { port: 0, preset: `${name}-default` },
  });
  const option = (values, name) => values.slice(values.indexOf(name), values.indexOf(name) + 2);
  const plans = catalogueStartPlans(
    [
      { site: 'alpha', cfg: site('alpha') },
      { site: 'beta', cfg: site('beta') },
    ],
    {
      config: 'catalogue.yml',
      repo: 'checkout',
      'startup-timeout': '5000',
      'allow-live-writes': true,
      preset: 'demo',
      port: '9911',
      state: 'alpha-state.json',
      'solution-root': ['solutions/a'],
    },
    'beta',
  );
  assert.deepEqual(
    plans.map((plan) => plan.site),
    ['alpha', 'beta'],
  );
  for (const plan of plans) {
    const { values } = cliArgs(plan.cfg, 'serve', plan.args);
    assert.deepEqual(option(values, '--site'), ['--site', plan.site]);
    assert.deepEqual(option(values, '--config'), ['--config', path.resolve('catalogue.yml')]);
    assert.deepEqual(option(values, '--repo'), ['--repo', path.resolve('checkout')]);
    assert.ok(
      values.includes('--allow-live-writes'),
      'live writes are allowed for every runtime of the command, or none',
    );
  }
  // --preset, --port, --state and --solution-root apply to the selected site (beta); the other
  // sites keep their catalogue settings.
  const [alpha, beta] = plans.map((plan) => cliArgs(plan.cfg, 'serve', plan.args).values);
  assert.deepEqual(
    [option(alpha, '--preset'), option(alpha, '--port'), alpha.includes('--state'), alpha.includes('--solution-root')],
    [['--preset', 'alpha-default'], ['--port', '0'], false, false],
  );
  assert.deepEqual(
    [option(beta, '--preset'), option(beta, '--port'), option(beta, '--state'), option(beta, '--solution-root')],
    [
      ['--preset', 'demo'],
      ['--port', '9911'],
      ['--state', path.resolve('alpha-state.json')],
      ['--solution-root', path.resolve('solutions/a')],
    ],
  );
  const off = cliArgs(site('alpha'), 'serve', { 'allow-live-writes': false }).values;
  assert.equal(off.includes('--allow-live-writes'), false, 'live writes stay off unless the flag is given');
  const projected = cliArgs(
    site('alpha'),
    'serve',
    { 'allow-live-writes': true },
    { configFile: path.join(os.tmpdir(), 'alpha.project.yml'), defaultPortal: 'alpha' },
  ).values;
  assert.ok(projected.includes('--allow-live-writes'), 'a project runtime gets the flag too');
  const plain = cliArgs(site('alpha'), 'serve', {}).values;
  assert.ok(
    !plain.includes('--config') && !plain.includes('--repo'),
    'without --config the Mirage reads the default catalogue, as this command did',
  );
  assert.deepEqual(
    option(cliArgs(site('alpha'), 'serve', { port: 0 }).values, '--port'),
    ['--port', '0'],
    'numeric zero still requests an ephemeral port',
  );
  const project = cliArgs(
    site('alpha'),
    'serve',
    { config: 'catalogue.yml', repo: 'checkout' },
    { configFile: path.join(os.tmpdir(), 'alpha.project.yml'), defaultPortal: 'alpha' },
  ).values;
  assert.ok(
    !project.includes('--config') && !project.includes('--repo'),
    'a project file names everything its runtime reads',
  );
});

test('mirage stop keeps the record of a live process whose start identity cannot be verified, and never signals it', async (t) => {
  const { stopOwnedSessions, ownedSessions, processIdentity } = await import('../lense/commands/mirage.mjs');
  const root = tempDirSync('paqvilo-mirage-unverified-');
  const paths = {
    discoveryRoot: path.join(root, 'simulator'),
    ownershipFile: path.join(root, 'mirage', 'sessions.json'),
    logRoot: path.join(root, 'logs'),
  };
  fs.mkdirSync(paths.discoveryRoot, { recursive: true });
  const idle = () =>
    spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const unreadable = idle(),
    unrecorded = idle();
  // The exit of each child is observed here; whether a PID is in use says nothing about which process holds it.
  const exits = new Map([unreadable, unrecorded].map((child) => [child, once(child, 'exit')]));
  const running = (child) => child.exitCode === null && child.signalCode === null;
  ownedFixture(t).add(() => {
    for (const child of [unreadable, unrecorded]) {
      try {
        child.kill();
      } catch {
        /* exited */
      }
    }
  });
  ownedFixture(t).remove(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await Promise.all([unreadable, unrecorded].map((child) => new Promise((resolve) => child.once('spawn', resolve))));
  const sourceDir = path.join(root, 'portal');
  const record = (child, processIdentity) => ({
    pid: child.pid,
    processIdentity,
    sourceDir,
    discovery: path.join(paths.discoveryRoot, `session-${child.pid}.json`),
    url: 'http://127.0.0.1:9/',
    ready: true,
  });
  fs.mkdirSync(path.dirname(paths.ownershipFile), { recursive: true });
  fs.writeFileSync(
    paths.ownershipFile,
    JSON.stringify({
      version: 1,
      sessions: [record(unreadable, processIdentity(unreadable.pid)), record(unrecorded, null)],
    }),
  );

  // The first identity cannot be read now (PowerShell timing out on a busy machine, say); the
  // second was never recorded. Neither is proof of a reused process ID, nor safe to signal.
  const identityOf = (pid) => (pid === unreadable.pid ? null : processIdentity(pid));
  const signals = [];
  const report = await stopOwnedSessions({
    paths,
    sourceDir,
    identityOf,
    kill: (pid, signal) => signals.push([pid, signal]),
  });
  assert.deepEqual([report.stopped, report.pruned, report.remaining], [[], [], []]);
  assert.deepEqual(
    report.unverified.map((item) => [item.pid, item.reason]),
    [
      [unreadable.pid, 'its start identity could not be read now; run stop again'],
      [unrecorded.pid, 'no start identity was recorded when it started, so it is never signalled'],
    ],
  );
  assert.deepEqual(signals, [], 'an unverified process is never signalled');
  assert.ok(running(unreadable) && running(unrecorded), "both processes are still the test's running children");
  assert.deepEqual(
    (await ownedSessions(paths)).map((item) => item.pid),
    [unreadable.pid, unrecorded.pid],
    'the records stay for a later stop',
  );

  // Once the identity can be read again, stop ends that process.
  const again = await stopOwnedSessions({ paths, sourceDir });
  assert.deepEqual(
    again.stopped.map((item) => item.pid),
    [unreadable.pid],
  );
  await exits.get(unreadable);
  assert.deepEqual(
    again.unverified.map((item) => item.pid),
    [unrecorded.pid],
  );
  assert.ok(running(unrecorded), 'the process without a recorded identity was left running');
});

// @test-kind contract: the printed app link of a model-driven runtime names the apps origin the runtime reports, and the portal origin for a record without one
test('the printed model-driven app link opens the apps origin the runtime reports', async () => {
  const { printStandalonePortalSessions } = await import('../lense/commands/mirage.mjs');
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  try {
    const cfg = { runtime: { kind: 'model-driven' } };
    printStandalonePortalSessions(
      [{ site: 'alpha', cfg, session: { url: 'http://127.0.0.1:4100', appsUrl: 'http://127.0.0.1:4101/' } }],
      [],
    );
    printStandalonePortalSessions([{ site: 'beta', cfg, session: { url: 'http://127.0.0.1:4200' } }], []);
  } finally {
    console.log = original;
  }
  assert.match(lines[0], /^app +alpha +http:\/\/127\.0\.0\.1:4101\/main\.aspx \(model-driven;/);
  assert.match(lines[1], /^app +beta +http:\/\/127\.0\.0\.1:4200\/main\.aspx \(model-driven;/);
});

test('a Mirage start URL opens app and administration paths on the origin the runtime reports for them', () => {
  const session = {
    url: 'http://127.0.0.1:8787',
    appsUrl: 'http://127.0.0.1:8788',
    adminUrl: 'http://127.0.0.1:8789/_sim/',
  };
  assert.equal(mirageStartUrl(session, '/main.aspx'), 'http://127.0.0.1:8788/main.aspx');
  assert.equal(mirageStartUrl(session, '/_apps/code/'), 'http://127.0.0.1:8788/_apps/code/');
  assert.equal(mirageStartUrl(session, '/_sim/'), 'http://127.0.0.1:8789/_sim/');
  assert.equal(mirageStartUrl(session, '/_setup/'), 'http://127.0.0.1:8789/_setup/');
  assert.equal(
    mirageStartUrl(session, '/_apps/portal-documents/a.pdf'),
    'http://127.0.0.1:8787/_apps/portal-documents/a.pdf',
  );
  assert.equal(mirageStartUrl(session, '/home'), 'http://127.0.0.1:8787/home');
  assert.equal(mirageStartUrl(session), 'http://127.0.0.1:8787/');
});

test('a Mirage start URL opens a path on the administration origin exactly when adminServes serves it', () => {
  const session = {
    url: 'http://127.0.0.1:8787',
    appsUrl: 'http://127.0.0.1:8788',
    adminUrl: 'http://127.0.0.1:8789/_sim/',
  };
  const portal = 'http://127.0.0.1:8787';
  const apps = 'http://127.0.0.1:8788';
  const admin = 'http://127.0.0.1:8789';
  const table = [
    ['/_sim/', admin],
    ['/_sim/x?y#z', admin],
    ['/__sim/api/status', admin],
    ['/_setup/', admin],
    ['/', portal],
    ['/main.aspx', apps],
    ['/_apps/code/', apps],
    // Portal pages under the administration prefix stay with the portal listener.
    ['/__sim/sign-in', portal],
  ];
  for (const [startPath, origin] of table) {
    assert.equal(mirageStartUrl(session, startPath), origin + startPath, startPath);
    const pathname = startPath.split(/[?#]/, 1)[0];
    assert.equal(adminServes(pathname), origin === admin, `adminServes(${pathname})`);
  }
});

test('a Code App dev server is given the origin that serves the Code Apps surface when the runtime reports one', () => {
  const withApps = { url: 'http://127.0.0.1:8787/', appsUrl: 'http://127.0.0.1:8788/' };
  assert.equal(codeAppRuntimeOrigin(withApps), 'http://127.0.0.1:8788');
  assert.equal(codeAppRuntimeOrigin({ url: 'http://127.0.0.1:8787/' }), 'http://127.0.0.1:8787');
});

test('a Mirage start URL keeps the query and fragment of the start path exactly', () => {
  const session = {
    url: 'http://127.0.0.1:8787',
    appsUrl: 'http://127.0.0.1:8788',
    adminUrl: 'http://127.0.0.1:8789/_sim/',
  };
  assert.equal(mirageStartUrl(session, '/_apps/code/?a=1#frag'), 'http://127.0.0.1:8788/_apps/code/?a=1#frag');
  assert.equal(mirageStartUrl(session, '/_sim/?b=2#c'), 'http://127.0.0.1:8789/_sim/?b=2#c');
  assert.equal(mirageStartUrl(session, '/home?x=1#top'), 'http://127.0.0.1:8787/home?x=1#top');
});

test('a Mirage start URL without reported apps or admin URLs stays on the portal address', () => {
  const portalOnly = { url: 'http://127.0.0.1:8787' };
  assert.equal(mirageStartUrl(portalOnly, '/_apps/code/'), 'http://127.0.0.1:8787/_apps/code/');
  assert.equal(mirageStartUrl(portalOnly, '/_sim/?a=1#f'), 'http://127.0.0.1:8787/_sim/?a=1#f');
  assert.equal(
    mirageStartUrl({ ...portalOnly, appsUrl: 'http://127.0.0.1:8788' }, '/_sim/'),
    'http://127.0.0.1:8787/_sim/',
  );
  assert.equal(
    mirageStartUrl({ ...portalOnly, adminUrl: 'http://127.0.0.1:8789/_sim/' }, '/main.aspx'),
    'http://127.0.0.1:8787/main.aspx',
  );
});

test('the development opening line prints the start URL it was given; a plain development start is unchanged', () => {
  const config = { origin: 'https://portal.invalid', site: { startPath: '/_apps/code/' } };
  assert.equal(
    devStartUrl({ ...config, startUrl: 'http://127.0.0.1:8788/_apps/code/?a=1#f' }),
    'http://127.0.0.1:8788/_apps/code/?a=1#f',
  );
  assert.equal(devStartUrl(config), 'https://portal.invalid/_apps/code/');
  assert.equal(devStartUrl({ origin: 'https://portal.invalid', site: {} }), 'https://portal.invalid/');
});

test('declared organization starts, reuses and stops two portal origins under one state owner', async (t) => {
  const classic = isolatedFixture();
  const work = tempDirSync('paqvilo-shared-organization-');
  ownedFixture(t).remove(() => {
    classic.cleanup();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const config = path.join(work, 'paqvilo.config.yml');
  const catalogue = {
    portals: 'all',
    organizations: {
      local: {
        portals: ['first', 'second'],
        stateFile: '.paqvilo/local/state.json',
        solutionRoots: ['./solution'],
        dataverse: { enabled: true, port: 0 },
      },
    },
    sites: {
      first: {
        source: classic.dir,
        mirage: { profiles: { team: { startPath: '/team/' } } },
        environments: { dev: 'https://first.example.invalid' },
      },
      second: { source: ENHANCED, environments: { dev: 'https://second.example.invalid' } },
    },
  };
  fs.mkdirSync(path.join(work, 'solution/Other'), { recursive: true });
  fs.writeFileSync(
    path.join(work, 'solution/Other/Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>SharedFixture</UniqueName></SolutionManifest></ImportExportXml>',
  );
  fs.writeFileSync(config, JSON.stringify(catalogue));
  const command = async (action, ...args) => {
    const result = await runCli('mirage', action, '--config', config, '--json', ...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return json(result);
  };
  try {
    const { portals } = await command('start', '--profile', 'team');
    assert.equal(portals.length, 2);
    const [first, second] = portals;
    assert.equal(first.pid, second.pid);
    assert.notEqual(first.url, second.url);
    assert.equal(first.stateFile, path.join(work, '.paqvilo/local/state.json'));
    assert.equal(first.stateFile, second.stateFile);
    const status = await command('status');
    assert.equal(status.sessions.find((item) => item.url === first.url).runtime.startupPreset.profile, 'team');
    assert.equal(status.sessions.find((item) => item.url === second.url).runtime.startupPreset.profile, undefined);
    assert.deepEqual(status.sessions.map((item) => item.url).sort(), [first.url, second.url].sort());
    assert.ok(status.sessions.every((item) => item.owned && item.ready));
    assert.deepEqual(status.sessions.map((session) => session.site).sort(), ['first', 'second']);
    assert.equal(new Set(status.sessions.map((session) => session.runtime.links.dataverseApi)).size, 1);
    assert.ok(status.sessions[0].runtime.links.dataverseApi);
    const repeated = await command('start', '--profile', 'team');
    assert.deepEqual(
      repeated.portals.map((item) => [item.url, item.started]),
      [
        [first.url, false],
        [second.url, false],
      ],
    );
    const report = await command('stop', '--site', 'second');
    assert.deepEqual(
      report.stopped.map((item) => item.pid),
      [first.pid],
    );
    const selected = await command('start', '--site', 'second', '--portals', 'selected', '--port', '0');
    assert.equal(selected.organization, 'local');
    assert.equal(selected.stateFile, first.stateFile);
    assert.deepEqual(
      selected.portals.map((entry) => entry.id),
      ['second', 'first'],
    );
  } finally {
    await command('stop');
  }
});

test('organization membership is exclusive and shared settings have one owner', () => {
  const sites = { first: {}, second: {} };
  const shared = { portals: ['first', 'second'] };
  const organizations = { shared };
  assert.throws(
    () => catalogueRoot({ sites, organizations: { shared, other: { portals: ['first'] } } }),
    /first already belongs to a shared organization/,
  );
  assert.throws(
    () => catalogueRoot({ sites, organizations: { shared: { portals: ['missing'] } } }),
    /names unknown site missing/,
  );
  assert.throws(
    () => catalogueRoot({ sites: { ...sites, first: { mirage: { dataverse: { enabled: true } } } }, organizations }),
    /Move sites.first.mirage.dataverse to organizations.shared/,
  );
});

test('the organization checkpoint follows common Solution sources independent of the first portal', () => {
  const state = (site, branch) =>
    catalogueStateFile('state', {
      site: { organization: { id: 'group' } },
      siteName: site,
      sourceDir: site,
      origin: 'https://' + site + '.example.invalid',
      sourceSelection: { name: site, portal: { root: site }, solutions: { root: 'solutions', branch } },
    });
  assert.equal(state('one', 'main'), state('two', 'main'));
  assert.notEqual(state('one', 'main'), state('one', 'other'));
});
