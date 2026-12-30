// @test-kind contract: Mirage Solution layer order is Paqvilo's designed runtime behaviour, checked with local fixtures
// Solution layer order: catalogue roots are layered in their dependency order, then as listed (the order
// Solution discovery, bootstrap and the data scaffold use) unless a site sets
// mirage.solutionOrder: explicit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { createFixture, tempDirSync } from './fixture.mjs';
import { loadConfig } from '../lense/config.mjs';
import { mirageSettings } from '../lense/config-schema.mjs';
import { discoverSolutionRoots } from '../mirage/lib/solution-roots.mjs';
import { scanSolutionSources } from '../mirage/lib/solution-schema.mjs';
import {
  derivedSolutionOrder,
  discoveries,
  initProject,
  mirageReadiness,
  miragePaths,
} from '../lense/commands/mirage.mjs';
import { toolkitCommandHint } from './toolkit-cli.mjs';
import { runtimeHost, runMirage } from './helpers/mirage-in-process.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { HOLDS_ON_WINDOWS, holdFile, withoutWaits } from '../mirage/test/support/held-file.mjs';
import { ownStartedRuntimes } from './helpers/mirage-runtimes.mjs';
import { boundedCommand, RUNTIME_COMMAND_HANG_GUARD_MS, SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { fileURLToPath } from 'node:url';
const STANDARD = ['createdon', 'createdby', 'modifiedon', 'modifiedby', 'statecode', 'statuscode'];
const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name.toLowerCase()}</LogicalName></attribute>`;
/** A full table definition has the primary key and every standard system column. */
const entityXml = (name, full) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><attributes>${
    full
      ? attribute(`${name}Id`, 'primarykey') +
        STANDARD.map((column) => attribute(column, column.endsWith('by') ? 'lookup' : 'datetime')).join('')
      : ''
  }${attribute('sample_name', 'nvarchar')}</attributes></entity></EntityInfo></Entity>`;
const solutionXml = (name) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>2</Managed><Publisher><CustomizationPrefix>sample</CustomizationPrefix></Publisher><RootComponents /></SolutionManifest></ImportExportXml>`;

/** Two Solution roots whose name order is the opposite of their dependency order. */
function solutionRoots(work) {
  const write = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const extension = path.join(work, 'solutions', 'A_Extension');
  const core = path.join(work, 'solutions', 'Z_Core');
  write(path.join(extension, 'Other', 'Solution.xml'), solutionXml('A_Extension'));
  write(path.join(extension, 'Entities', 'sample_item', 'Entity.xml'), entityXml('sample_item', false));
  write(path.join(core, 'Other', 'Solution.xml'), solutionXml('Z_Core'));
  write(path.join(core, 'Entities', 'sample_item', 'Entity.xml'), entityXml('sample_item', true));
  return { extension, core };
}

function workspace(t, mirage) {
  const portal = createFixture();
  const work = tempDirSync('paqvilo-solution-order-');
  // Removed after the runtimes the test started have been ended.
  ownedFixture(t).remove(() => {
    portal.cleanup();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const roots = solutionRoots(work);
  const config = path.join(work, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    JSON.stringify(
      {
        defaultSite: 'site',
        sites: {
          site: {
            source: portal.dir,
            environments: { dev: 'https://portal.example.com' },
            mirage: { solutionRoots: [roots.extension, roots.core], ...mirage(work) },
          },
        },
      },
      null,
      2,
    ),
  );
  return { work, config, roots };
}

test('Solution roots are layered in their dependency order, whatever the order they are listed in', async (t) => {
  const work = tempDirSync('paqvilo-solution-derive-');
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const { extension, core } = solutionRoots(work);
  // The default cache is the current directory's .paqvilo: keep this test's parse cache inside its own folder.
  const options = { cacheFile: path.join(work, 'cache/solution-discovery.json') };
  assert.deepEqual(await derivedSolutionOrder([extension, core], options), [core, extension]);
  assert.deepEqual(await derivedSolutionOrder([core, extension], options), [core, extension]);
  assert.deepEqual(await derivedSolutionOrder([extension], options), [extension]);
  assert.ok(fs.existsSync(options.cacheFile), 'the ordering cache is written where the caller asked');
  assert.throws(
    () => mirageSettings({ solutionOrder: 'alphabetical' }, 'sites.site.mirage'),
    /solutionOrder must be derived .* or explicit/,
  );
  assert.doesNotThrow(() => mirageSettings({ solutionOrder: 'explicit' }, 'sites.site.mirage'));
});

// @test-kind contract: independent Solutions keep the order they are listed in, so the listed order decides which one applies last (mirage/docs/bootstrap-and-sources.md)
test('Solution roots without a dependency between them keep their listed order', async (t) => {
  const work = tempDirSync('paqvilo-solution-listed-');
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const { extension, core } = solutionRoots(work);
  const independent = (name) => {
    const root = path.join(work, 'solutions', name);
    fs.mkdirSync(path.join(root, 'Other'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Other', 'Solution.xml'), solutionXml(name));
    return root;
  };
  const [first, last] = [independent('M_First'), independent('B_Last')];
  // One cache for every listing: the order is not part of what it holds.
  const cacheFile = path.join(work, 'cache/solution-discovery.json');
  const order = (...roots) => derivedSolutionOrder(roots, { cacheFile });
  assert.deepEqual(await order(first, last), [first, last]);
  assert.deepEqual(await order(last, first), [last, first]);
  // Dependencies come first, and only a root that waits for one moves.
  assert.deepEqual(await order(extension, first, core, last), [first, core, extension, last]);
});

// @test-kind contract: roots nobody listed are ordered by name without regard to case, the same on every file system
test('Solution roots found beside the portal, and Solutions in one root, are ordered by name', async (t) => {
  const work = fs.realpathSync(tempDirSync('paqvilo-solution-found-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  for (const name of ['c_third', 'B_second', 'a_first']) {
    fs.mkdirSync(path.join(work, name, 'Other'), { recursive: true });
    fs.writeFileSync(path.join(work, name, 'Other', 'Solution.xml'), solutionXml(name));
  }
  const nested = await scanSolutionSources([work], { order: 'derived' });
  const names = ['a_first', 'B_second', 'c_third'];
  assert.deepEqual(
    nested.layers.map((layer) => layer.name),
    names,
  );
  const portal = path.join(work, 'portal');
  fs.mkdirSync(path.join(portal, '.git'), { recursive: true });
  const readdir = fsPromises.readdir;
  for (const listed of [(entries) => entries, (entries) => entries.reverse()]) {
    t.mock.method(fsPromises, 'readdir', async (...args) => listed(await readdir(...args)));
    assert.deepEqual(
      (await discoverSolutionRoots(portal)).map((root) => path.basename(root)),
      names,
    );
    t.mock.restoreAll();
  }
});

async function writtenProject(t) {
  const site = workspace(t, (work) => ({ project: path.join(work, 'projects', 'held.project.yml') }));
  const cfg = await loadConfig({ config: site.config }, {});
  const { file } = await initProject(cfg, {});
  return { cfg, file, written: fs.readFileSync(file, 'utf8') };
}

for (const noLinks of [false, true])
  test(`init does not replace a file created during preparation (noLinks=${noLinks})`, async (t) => {
    const { cfg, file } = await writtenProject(t);
    await fsPromises.rm(file);
    const external = '# Saved by another editor\n';
    let create = true;
    for (const op of ['link', 'rename']) {
      const original = fsPromises[op];
      t.mock.method(fsPromises, op, async (from, to, ...args) => {
        if (to === file) {
          if (create) {
            create = false;
            await fsPromises.writeFile(file, external, { flag: 'wx' });
          }
          if (op === 'link' && noLinks) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
        }
        return original(from, to, ...args);
      });
    }
    await assert.rejects(initProject(cfg), /already exists/);
    assert.equal(await fsPromises.readFile(file, 'utf8'), external);
    assert.deepEqual(await fsPromises.readdir(path.dirname(file)), [path.basename(file)]);
    await fsPromises.rm(file);
    assert.equal((await initProject(cfg)).file, file);
  });

// @test-kind contract: a forced replacement and its validation rollback retain the project's access permissions.
for (const rollback of [false, true])
  test(`init --force preserves project permissions on ${rollback ? 'rollback' : 'replacement'}`, async (t) => {
    const { cfg, file, written } = await writtenProject(t);
    const previous = '# prior project\n' + written;
    await fsPromises.writeFile(file, previous);
    // Two personal files cause validation to fail after replacement.
    if (rollback) {
      for (const suffix of ['.local.yml', '.local.json'])
        await fsPromises.writeFile(file.replace(/\.yml$/, suffix), '{}');
    }
    const mode = rollback ? 0o640 : 0o600;
    if (process.platform !== 'win32') {
      const mask = process.umask(0o022);
      t.after(() => process.umask(mask));
      await fsPromises.chmod(file, mode);
    }
    const init = initProject(cfg, { force: true });
    if (rollback) await assert.rejects(init, /did not load, so the earlier file was kept/);
    else await init;
    assert.equal(await fsPromises.readFile(file, 'utf8'), rollback ? previous : written);
    if (process.platform !== 'win32') assert.equal((await fsPromises.stat(file)).mode & 0o777, mode);
    assert.deepEqual(
      (await fsPromises.readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp')),
      [],
    );
  });

test('init --force keeps a change made while Windows held the previous file', HOLDS_ON_WINDOWS, async (t) => {
  const { cfg, file, written } = await writtenProject(t);
  const edited = '# Newer edit\n' + written;
  const hold = holdFile(t, file, { times: 1, onRefusal: () => fsPromises.writeFile(file, edited) });
  await assert.rejects(initProject(cfg, { force: true }), /changed during/);
  assert.equal(hold.refusals, 1);
  assert.equal(await fsPromises.readFile(file, 'utf8'), edited);
  assert.deepEqual(await fsPromises.readdir(path.dirname(file)), [path.basename(file)]);
});

for (const [force, edit] of [
  [false, 'invalid'],
  [true, 'invalid'],
  [true, 'missing version'],
  [true, 'valid'],
])
  test(`init retains a later edit during project validation (force=${force}, ${edit})`, async (t) => {
    const { cfg, file, written } = await writtenProject(t);
    if (!force) await fsPromises.rm(file);
    const external = {
      invalid: 'incomplete: [\n',
      'missing version': 'site: newly-saved\n',
      valid: '# Newer edit\n' + written,
    }[edit];
    let edited = false;
    for (const op of ['link', 'rename', 'copyFile']) {
      const original = fsPromises[op];
      t.mock.method(fsPromises, op, async (from, to, ...args) => {
        await original(from, to, ...args);
        if (!edited && to === file) {
          edited = true;
          await fsPromises.writeFile(file, external);
        }
      });
    }
    await assert.rejects(initProject(cfg, { force }), /changed during/);
    assert.equal(await fsPromises.readFile(file, 'utf8'), external);
    assert.deepEqual(await fsPromises.readdir(path.dirname(file)), [path.basename(file)]);
  });

// @test-kind contract: mirage init --force replaces a project file that another program has open for a moment
test('init waits for a program that has the project file open', HOLDS_ON_WINDOWS, async (t) => {
  const { cfg, file, written } = await writtenProject(t);
  fs.writeFileSync(file, '# edited\n' + written);
  const held = holdFile(t, file);
  await initProject(cfg, { force: true });
  assert.equal(held.refusals, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), written);
});

// @test-kind contract: mirage init --force that cannot replace the project file keeps it and leaves no temporary file
test('init that cannot replace the project file leaves no temporary file behind', async (t) => {
  const { cfg, file, written } = await writtenProject(t);
  withoutWaits(t);
  holdFile(t, file, { times: Infinity });
  await assert.rejects(initProject(cfg, { force: true }), { code: 'EPERM' });
  assert.equal(fs.readFileSync(file, 'utf8'), written);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('init writes solutionOrder derived with the solutions in dependency order; an explicit site keeps its list and is told the difference', async (t) => {
  const derivedSite = workspace(t, (work) => ({ project: path.join(work, 'derived.project.yml') }));
  const derivedCfg = await loadConfig({ config: derivedSite.config }, {});
  assert.equal(derivedCfg.mirageConfig.solutionOrder, 'derived');
  const written = await initProject(derivedCfg, {});
  assert.equal(written.solutionOrder, 'derived');
  assert.deepEqual(
    written.solutions.map((solution) => path.basename(solution.root)),
    ['Z_Core', 'A_Extension'],
  );
  const document = YAML.parse(fs.readFileSync(written.file, 'utf8'));
  assert.equal(document.solutionOrder, 'derived');
  assert.deepEqual(
    document.solutions.map((solution) => solution.id),
    ['Z_Core', 'A_Extension'],
  );
  assert.ok(!written.notes.some((note) => note.includes('solutionOrder')));

  const explicitSite = workspace(t, (work) => ({
    project: path.join(work, 'explicit.project.yml'),
    solutionOrder: 'explicit',
  }));
  const explicitCfg = await loadConfig({ config: explicitSite.config }, {});
  const kept = await initProject(explicitCfg, {});
  assert.equal(kept.solutionOrder, 'explicit');
  assert.deepEqual(
    kept.solutions.map((solution) => path.basename(solution.root)),
    ['A_Extension', 'Z_Core'],
  );
  assert.equal(YAML.parse(fs.readFileSync(kept.file, 'utf8')).solutionOrder, 'explicit');
  assert.ok(
    kept.notes.some((note) =>
      note.includes(
        'solutionOrder: explicit keeps the listed order A_Extension → Z_Core; the dependency order is Z_Core → A_Extension',
      ),
    ),
  );
});

test('doctor reports the order a runtime uses and warns when an explicit order differs from the dependency order', async (t) => {
  const dependencies = { projects: [{ name: 'mirage', ready: true }] };
  const checkPort = async () => true;
  const derivedSite = workspace(t, () => ({}));
  const derived = await mirageReadiness(await loadConfig({ config: derivedSite.config }, {}), {
    dependencies,
    checkPort,
  });
  assert.equal(derived.solutionRoots.order, 'derived');
  assert.deepEqual(
    derived.solutionRoots.roots.map((root) => path.basename(root.path)),
    ['Z_Core', 'A_Extension'],
  );
  assert.ok(!derived.warnings.some((warning) => warning.includes('dependency order')));

  const explicitSite = workspace(t, () => ({ solutionOrder: 'explicit' }));
  const explicit = await mirageReadiness(await loadConfig({ config: explicitSite.config }, {}), {
    dependencies,
    checkPort,
  });
  assert.equal(explicit.solutionRoots.order, 'explicit');
  assert.deepEqual(
    explicit.solutionRoots.roots.map((root) => path.basename(root.path)),
    ['A_Extension', 'Z_Core'],
  );
  assert.deepEqual(
    explicit.solutionRoots.derivedOrder.map((root) => path.basename(root)),
    ['Z_Core', 'A_Extension'],
  );
  assert.ok(
    explicit.warnings.some((warning) =>
      /sites\.site\.mirage layers its Solution roots in the listed order A_Extension → Z_Core \(solutionOrder: explicit\), which differs from their dependency order Z_Core → A_Extension/.test(
        warning,
      ),
    ),
    explicit.warnings.join('\n'),
  );

  // A project file that keeps an explicit order out of dependency order is reported the same way.
  const projectSite = workspace(t, (work) => ({ project: path.join(work, 'old.project.yml') }));
  const project = path.join(projectSite.work, 'old.project.yml');
  fs.writeFileSync(
    project,
    YAML.stringify({
      version: 1,
      portals: [{ id: 'site', path: (await loadConfig({ config: projectSite.config }, {})).sourceDir }],
      solutions: [
        { id: 'ext', path: projectSite.roots.extension },
        { id: 'core', path: projectSite.roots.core },
      ],
      solutionOrder: 'explicit',
    }),
  );
  const old = await mirageReadiness(await loadConfig({ config: projectSite.config }, {}), { dependencies, checkPort });
  assert.equal(old.solutionRoots.order, 'explicit');
  const recommended = toolkitCommandHint([
    'mirage',
    'init',
    '--config',
    projectSite.config,
    '--repo',
    projectSite.work,
    '--site',
    'site',
    '--force',
  ]);
  assert.ok(
    old.warnings.some(
      (warning) =>
        warning.includes(
          `Mirage project ${project} layers its Solution roots in the listed order A_Extension → Z_Core`,
        ) && warning.endsWith(`Set solutionOrder: derived or rerun ${recommended}.`),
    ),
    old.warnings.join('\n'),
  );
});

// Which roots a start hands its runtime, in which order, and whether it reuses a runtime is decided by the command:
// it runs in this process against runtime doubles (test/helpers/mirage-in-process.mjs), whose argv is what a real
// runtime would be started with. That a runtime layers the roots as its argv says is
// mirage/test/importer-bootstrap.test.mjs (derived and explicit) and, across the process boundary, the test below.
// Hang guard only: one scenario of two site workspaces with four starts and two stops between them.
// On a loaded slow host it is slow, not hung, and overran the lane's 180 s hang guard while still progressing.
const START_ORDER_HANG_GUARD_MS = SCENARIO_HANG_GUARD_MS;
test(
  'mirage start hands the Mirage its catalogue Solution roots in dependency order unless the site keeps an explicit order',
  { timeout: START_ORDER_HANG_GUARD_MS },
  async (t) => {
    const host = runtimeHost(t);
    const run = (...args) => runMirage(args, { host });
    /** The Solution order and roots on the command line of the runtime with this PID. */
    const handed = (pid) => {
      const { argv } = host.runtime(pid);
      return [
        argv[argv.indexOf('--solution-order') + 1],
        argv.flatMap((value, index) => (value === '--solution-root' ? [path.basename(argv[index + 1])] : [])),
      ];
    };
    for (const [mirage, expected] of [
      [{}, ['Z_Core', 'A_Extension']],
      [{ solutionOrder: 'explicit' }, ['A_Extension', 'Z_Core']],
    ]) {
      const site = workspace(t, () => ({ port: 0, ...mirage }));
      const started = await run('mirage', 'start', '--config', site.config, '--startup-timeout', '120000', '--json');
      let passed = false;
      try {
        assert.equal(started.status, 0, started.stdout + started.stderr);
        const session = JSON.parse(started.stdout);
        assert.deepEqual(
          session.launch.solutionRoots.map((root) => path.basename(root)),
          expected,
        );
        assert.deepEqual(
          handed(session.pid),
          [mirage.solutionOrder ?? 'derived', expected],
          'the runtime is started with them in that order',
        );
        if (mirage.solutionOrder === 'explicit') {
          const repeated = await run('mirage', 'start', '--config', site.config, '--json');
          assert.equal(repeated.status, 0, repeated.stdout + repeated.stderr);
          assert.equal(JSON.parse(repeated.stdout).pid, session.pid, 'the same explicit order reuses its runtime');
          const catalogue = JSON.parse(fs.readFileSync(site.config, 'utf8'));
          catalogue.sites.site.mirage.solutionRoots.reverse();
          fs.writeFileSync(site.config, JSON.stringify(catalogue));
          // The original runtime is still live on the site's default state file, so the reordered one keeps its own.
          const reordered = await run(
            'mirage',
            'start',
            '--config',
            site.config,
            '--state',
            path.join(path.dirname(site.config), 'reordered state.json'),
            '--json',
          );
          assert.equal(reordered.status, 0, reordered.stdout + reordered.stderr);
          const newSession = JSON.parse(reordered.stdout);
          assert.notEqual(newSession.pid, session.pid, 'changing explicit layer order must not reuse the old runtime');
          assert.deepEqual(handed(newSession.pid), ['explicit', [...expected].reverse()]);
        }
        passed = true;
      } finally {
        const stopped = await run('mirage', 'stop', '--config', site.config, '--json');
        // After a failure the stop still runs, but its check must not replace the failure that ended the test.
        if (passed) assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
      }
    }
  },
);

// The process boundary: one real runtime, started by the real command line with roots listed against their
// dependency order.
// Hang guard only: one real runtime start over two Solution roots, a read of its state and its stop.
// On a loaded slow host it is slow, not hung, and overran the lane's 180 s hang guard while still progressing.
const REAL_START_HANG_GUARD_MS = SCENARIO_HANG_GUARD_MS;
test(
  'a runtime started with an explicit Solution order layers the roots as the command line handed them over',
  { timeout: REAL_START_HANG_GUARD_MS },
  async (t) => {
    const site = workspace(t, () => ({ port: 0, solutionOrder: 'explicit' }));
    // The commands run from an empty folder, never the checkout: a start run from a project folder notes its record
    // folder there, and every status and stop of another test process run there would read it.
    const cwd = path.join(site.work, 'empty');
    fs.mkdirSync(cwd);
    // A start is allowed what the product allows it; both commands are ended with their test.
    const runCli = (...args) =>
      boundedCommand(
        t,
        process.execPath,
        [fileURLToPath(new URL('../lense/cli.mjs', import.meta.url)), ...args],
        {
          cwd,
          env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO_|GIT_)/.test(key))),
        },
        { guardMs: RUNTIME_COMMAND_HANG_GUARD_MS },
      );
    const started = await runCli('mirage', 'start', '--config', site.config, '--json');
    // A start that was ended before it answered has still recorded its runtime in the catalogue's state folder.
    ownStartedRuntimes(t, started.stdout, {
      ownershipFile: path.join(site.work, '.paqvilo', 'mirage', 'sessions.json'),
    });
    const paths = miragePaths({ stateDir: path.join(site.work, '.paqvilo') });
    let passed = false,
      session = null;
    try {
      assert.equal(started.status, 0, started.stdout + started.stderr);
      session = JSON.parse(started.stdout);
      const state = await (await fetch(new URL('/_sim/api/state?summary=1', session.url))).json();
      assert.deepEqual(
        state.status.bootstrap.solutionRoots.map((root) => path.basename(root)),
        ['A_Extension', 'Z_Core'],
        'the runtime layers them in that order',
      );
      // The runtime stamped its discovery file with this host, so this host lists it as its own.
      assert.ok(
        (await discoveries(paths, { probe: false })).some((item) => item.pid === session.pid),
        'the running runtime is discovered on its own host',
      );
      passed = true;
    } finally {
      const stopped = await runCli('mirage', 'stop', '--config', site.config, '--json');
      // After a failure the stop still runs, but its checks must not replace the failure that ended the test.
      if (passed) {
        assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
        assert.equal(
          fs.existsSync(path.join(paths.discoveryRoot, `session-${session.pid}.json`)),
          false,
          'the stop removes its discovery file',
        );
      }
    }
  },
);
