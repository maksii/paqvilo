// @test-kind unproven: the checks in this file exercise mirage stop scope with local fixtures; no native capture establishes the behaviour they assert.
import { makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
// Project stop hints: the advertised command stops exactly its runtime from other directories, across project edits.
// Catalogue, standalone and cleanup scopes have their own files.
//
// The commands run in this process against runtime doubles (test/helpers/mirage-in-process.mjs), and a hint is
// replayed as the argv it holds: which runtime that argv selects is decided from the ownership records. That each
// native shell hands a hint over as exactly that argv, and that its replay ends a real detached runtime, is
// test/mirage-process-boundary.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { listenerPort } from '../lense/stop-command.mjs';
import mirage, { miragePaths, updateOwnedSessions } from '../lense/commands/mirage.mjs';
import { standaloneMirageConfiguration } from '../lense/standalone-mirage.mjs';
import { workspace, alive, stopped, portalProject } from './helpers/mirage-in-process.mjs';
import { workspace as realWorkspace, alive as realAlive, stopped as realStopped } from './mirage-stop-workspace.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

// @test-kind contract: plain project stop hints stay readable and stop only the advertised runtime from other directories
test('plain project stop hints stay readable and stop only the advertised runtime from other directories', async (t) => {
  await plainProjectHints(t);
});

async function plainProjectHints(t) {
  const work = await workspace(t);
  const project = path.join(work.directory, 'plain project', 'organization.json');
  await fs.mkdir(path.dirname(project));
  await fs.writeFile(
    project,
    JSON.stringify({
      version: 2,
      runtime: { kind: 'model-driven' },
      solutions: [],
      simulation: { level: 'dry-run' },
    }),
  );
  const elsewhere = path.join(work.directory, 'empty replay directory');
  await fs.mkdir(elsewhere);
  const literalProject = path.join(
    work.directory,
    'literal $([char]65) ` %PAQ_HINT% !PAQ_HINT! & ^',
    'organization.json',
  );
  await fs.mkdir(path.dirname(literalProject));
  await fs.copyFile(project, literalProject);
  const started = (file, state) => work.start(['--project', file, '--state', state, '--port', '0']);
  // Every runtime starts up front and concurrently. Each replay must then stop exactly its own
  // runtime while the sibling and every runtime not replayed yet keep answering.
  const [sibling, session, literal] = await Promise.all([
    started(project, path.join(work.directory, 'sibling.json')),
    started(project, path.join(work.directory, 'selected.json')),
    started(literalProject, path.join(work.directory, 'literal.json')),
  ]);
  const running = new Set([session, literal]);
  const replayStops = async (selected) => {
    await work.replay(selected.stop, elsewhere);
    await stopped(selected);
    running.delete(selected);
    await Promise.all([sibling, ...running].map(alive));
  };
  assert.match(
    session.stop,
    /^npx paqvilo mirage stop --project /,
    'plain absolute project anchors ownership without an encoded cwd wrapper',
  );
  assert.ok(session.stop.includes(project), 'the selected project is directly reviewable');
  await replayStops(session);
  if (process.platform === 'win32')
    assert.match(literal.stop, /^node -e /, 'Windows shell-active project paths retain fixed encoded argv');
  else {
    assert.match(literal.stop, /^npx paqvilo mirage stop --project '/, 'POSIX literal quoting remains readable');
    assert.ok(
      literal.stop.includes("'" + literalProject + "'"),
      'the complete project path is one literal POSIX argument',
    );
  }
  await replayStops(literal);
}

// @test-kind contract: standalone settings-only catalogues keep editor settings without claiming a site, and invalid selected sites fail
test('standalone settings-only catalogues keep editor settings without claiming a site, and invalid selected sites fail', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-settings-only-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  // Shell settings such as PAQVILO_EDITOR or PAQVILO_SITE would otherwise override the catalogue under test.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('PAQVILO_')));
  for (const key of Object.keys(inherited)) delete process.env[key];
  t.after(() => Object.assign(process.env, inherited));
  const config = path.join(directory, 'settings.json');
  await fs.writeFile(config, JSON.stringify({ editor: 'code --profile Invented', sites: {} }));
  const cfg = standaloneMirageConfiguration(null, { config, runtime: 'model-driven' });
  assert.equal(cfg.editor, 'code --profile Invented');
  assert.equal(cfg.catalogueScope, null);
  assert.equal(cfg.stateDir, path.join(process.cwd(), '.paqvilo'));
  assert.throws(
    () => standaloneMirageConfiguration(null, { config, runtime: 'model-driven', site: 'missing' }),
    /Unknown Mirage configuration 'missing'/,
  );
  await fs.writeFile(
    config,
    JSON.stringify({ defaultSite: 'missing', sites: { first: { mirage: { runtime: { kind: 'model-driven' } } } } }),
  );
  assert.throws(
    () => standaloneMirageConfiguration(null, { config, runtime: 'model-driven' }),
    /Unknown Mirage configuration/,
  );
});

// One test per project edit, so the per-test limit covers a bounded number of runtimes.
// Hang guard only: one edit is two real detached runtimes, a shell replaying the stop hint and up to three commands.
// @test-kind security+contract: project stop hints survive valid path remaps, portal renames and removals without selecting a same-source sibling
for (const edit of ['path-remap', 'portal-rename', 'portal-remove'])
  test(
    `project stop hints survive valid path remaps, portal renames and removals without selecting a same-source sibling: ${edit}`,
    { timeout: SCENARIO_HANG_GUARD_MS },
    async (t) => {
      await editedProjectHint(t, edit);
    },
  );

async function editedProjectHint(t, edit) {
  const work = await realWorkspace(t);
  const config = path.join(work.directory, 'catalogue controls', 'selected.json');
  const other = path.join(path.dirname(config), 'unrelated.json');
  const project = path.join(work.directory, 'external projects', 'editable.json');
  const elsewhere = path.join(work.directory, 'replay edited project here');
  await fs.mkdir(path.dirname(project), { recursive: true });
  await fs.mkdir(elsewhere);
  await work.writeCatalogue(config);
  await work.writeCatalogue(other);
  const before = portalProject(path.join(work.alternate, 'portal'));
  await fs.writeFile(project, JSON.stringify(before));
  const sibling = await work.start([
    '--config',
    other,
    '--project',
    project,
    '--portal',
    'first',
    '--state',
    path.join(work.directory, 'unrelated state.json'),
    '--port',
    '0',
  ]);
  const selected = await work.start([
    '--config',
    config,
    '--project',
    project,
    '--portal',
    'first',
    '--state',
    path.join(work.directory, edit + '.json'),
    '--port',
    '0',
  ]);
  const after = structuredClone(before);
  if (edit === 'path-remap') after.portals[0].path = path.join(work.defaults, 'portal');
  else if (edit === 'portal-rename') {
    after.portals[0].id = 'renamed';
    after.defaultPortal = 'renamed';
  } else {
    after.portals.shift();
    after.defaultPortal = 'second';
  }
  await fs.writeFile(project, JSON.stringify(after));
  await work.replay(selected.stop, false, elsewhere);
  await realStopped(selected);
  await realAlive(sibling);
  if (edit !== 'portal-remove') return;
  // The project now lacks portal 'first': every action refuses it. They read the same files
  // and start nothing, so they run together.
  await Promise.all(
    ['start', 'dev', 'inspect'].map(async (action) => {
      const refused = await work.run([
        'mirage',
        action,
        '--config',
        config,
        '--project',
        project,
        '--portal',
        'first',
        ...(action === 'inspect' ? [] : ['--port', '0']),
        ...(action === 'dev' ? [] : ['--json']),
      ]);
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(
        refused.stdout + refused.stderr,
        /Unknown Mirage portal \\?"first\\?"|Portal 'first' is not configured/,
      );
    }),
  );
}

// @test-kind contract: a project stop without a portal selector includes recorded portals absent from current multi- and single-portal mappings
for (const count of [2, 1])
  test(`unqualified project stop includes recorded portals absent from current multi- and single-portal mappings: ${count} portal(s)`, async (t) => {
    await unqualifiedProjectStop(t, count);
  });

async function unqualifiedProjectStop(t, count) {
  const work = await workspace(t);
  const config = path.join(work.directory, 'catalogue controls', 'selected.json');
  const other = path.join(path.dirname(config), 'unrelated.json');
  const project = path.join(work.directory, 'external projects', 'editable.json');
  await fs.mkdir(path.dirname(project), { recursive: true });
  await work.writeCatalogue(config);
  await work.writeCatalogue(other);
  const before = portalProject(path.join(work.alternate, 'portal'));
  await fs.writeFile(project, JSON.stringify(before));
  // The sibling keeps its own state file: the project portal's default state file belongs to the group below.
  const sibling = await work.start([
    '--config',
    other,
    '--project',
    project,
    '--portal',
    'first',
    '--state',
    path.join(work.directory, 'unrelated state.json'),
    '--port',
    '0',
  ]);
  const group = await work.start(['--config', config, '--project', project, '--port', '0']);
  await fs.writeFile(
    project,
    JSON.stringify({
      ...before,
      defaultPortal: 'replacement',
      portals: Array.from({ length: count }, (_, index) => ({
        id: index ? 'another' : 'replacement',
        path: path.join(work.defaults, 'portal'),
      })),
    }),
  );
  const report = await work.run(['mirage', 'stop', '--config', config, '--project', project, '--json']);
  assert.equal(report.status, 0, report.stdout + report.stderr);
  assert.deepEqual(
    JSON.parse(report.stdout)
      .stopped.map(({ pid }) => pid)
      .sort(),
    group.portals.map(({ pid }) => pid).sort(),
  );
  for (const session of group.portals) await stopped(session);
  await alive(sibling);
}

// @test-kind contract: listener selectors normalize default ports without binding privileged listeners
test('listener selectors normalize default ports without binding privileged listeners', () => {
  assert.equal(listenerPort('http://127.0.0.1:80'), '80');
  assert.equal(listenerPort('https://localhost:443'), '443');
  assert.equal(listenerPort('http://127.0.0.1:1234'), '1234');
  assert.equal(listenerPort(null), undefined);
});

// @test-kind contract: a stop whose selection names a live session it could not verify keeps it, reports it and exits non-zero
test('a stop whose selection names a live session it could not verify keeps it, reports it and exits non-zero', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-stop-unverified-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const cfg = { stateDir: directory, runtime: { kind: 'model-driven' }, siteName: 'invented' };
  const stateFile = path.join(directory, 'state.json');
  // A record without a start identity: its live process is kept and never signalled.
  await updateOwnedSessions(miragePaths(cfg), () => [
    { pid: process.pid, stateFile, identity: { stateFile, runtime: { kind: 'model-driven' } } },
  ]);
  const output = [];
  t.mock.method(console, 'log', (value) => output.push(value));
  // Run from its own folder: a stop reads the catalogue and the .env of the folder it runs in, and the folder of the
  // test process is a checkout with the developer's own.
  const checkout = process.cwd();
  process.chdir(directory);
  let status;
  try {
    status = await mirage(cfg, { json: true }, ['stop']);
  } finally {
    process.chdir(checkout);
  }
  assert.equal(status, 2);
  const report = JSON.parse(output[0]);
  assert.equal(report.unverified.length, 1);
  assert.equal(report.unverified[0].pid, process.pid);
  assert.deepEqual(report.stopped, []);
  assert.deepEqual(report.remaining, []);
});
