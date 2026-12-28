// @test-kind contract: stop hints retain exact catalogue and project ownership and stop only selected processes
// Multi-portal and Power Pages stop hints keep their catalogue, checkout, state and port selectors,
// and human and JSON output advertise the same exact targets.
//
// A hint is the command a start prints; what it selects when it runs is decided by the stop command from the
// ownership records. Both run in this process against runtime doubles (test/helpers/mirage-in-process.mjs), and a
// hint is replayed as the argv it holds. That a shell hands a hint over as that argv, and that a real runtime ends
// when it does, is test/mirage-process-boundary.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { workspace, startOnPair, alive, stopped, hintCommands } from './helpers/mirage-in-process.mjs';

async function multiProject(t) {
  const work = await workspace(t);
  const config = path.join(work.directory, 'catalogue controls', 'custom.json');
  const other = path.join(path.dirname(config), 'unrelated.json');
  const project = path.join(work.directory, 'external projects', 'workspace.json');
  await fs.mkdir(path.dirname(project), { recursive: true });
  await fs.writeFile(
    project,
    JSON.stringify({
      version: 2,
      defaultPortal: 'first',
      portals: ['first', 'second'].map((id) => ({ id, path: path.join(work.alternate, 'portal') })),
      solutions: [],
    }),
  );
  await work.writeCatalogue(config);
  await work.writeCatalogue(other);
  // The sibling: an unrelated catalogue on the same source, which no hint below may stop.
  const sibling = () => work.start(['--config', other, '--repo', work.alternate, '--port', '0']);
  return { work, config, project, sibling };
}

test('multi-project human and JSON hints retain catalogue/project ownership and spare a same-source catalogue', async (t) => {
  const { work, config, project, sibling: startSibling } = await multiProject(t);
  // The sibling listens on any free port; the group on a free pair. Independent launches.
  const [sibling, { base, selected }] = await Promise.all([
    startSibling(),
    startOnPair(work, (base) => ['--config', config, '--project', project, '--port', base]).then(
      ({ base, started }) => ({ base, selected: started }),
    ),
  ]);
  assert.equal(selected.portals.length, 2);
  const human = await work.run(['mirage', 'start', '--config', config, '--project', project, '--port', base]);
  assert.equal(human.status, 0, human.stderr);
  const humanHint = /^Stop:\s+(.+)$/m.exec(human.stdout)?.[1];
  assert.equal(humanHint, selected.stop, 'human and JSON output advertise the same exact targets');
  await work.replay(humanHint);
  for (const session of selected.portals) await stopped(session);
  await alive(sibling);
});

test('a project-only hint never stops an unrelated same-source catalogue', async (t) => {
  const { work, project, sibling: startSibling } = await multiProject(t);
  const sibling = await startSibling();
  const projectOnly = await work.start(['--project', project, '--port', '0']);
  assert.notEqual(projectOnly.portals.length, 0, 'the project start reports the portals its hint must stop');
  await work.replay(projectOnly.stop);
  for (const session of projectOnly.portals) await stopped(session);
  await alive(sibling);
});

test('an explicit catalogue/project/port stop after a configuration edit stops exactly that group', async (t) => {
  const { work, config, project, sibling: startSibling } = await multiProject(t);
  const sibling = await startSibling();
  const { base, started: manualGroup } = await startOnPair(work, (base) => [
    '--config',
    config,
    '--project',
    project,
    '--port',
    base,
  ]);
  const edited = JSON.parse(await fs.readFile(config, 'utf8'));
  edited.sites.first.mirage.port = Number(base) + 4;
  await fs.writeFile(config, JSON.stringify(edited));
  const explicitRange = await work.run([
    'mirage',
    'stop',
    '--config',
    config,
    '--project',
    project,
    '--port',
    base,
    '--json',
  ]);
  assert.equal(explicitRange.status, 0, explicitRange.stdout + explicitRange.stderr);
  assert.deepEqual(
    JSON.parse(explicitRange.stdout)
      .stopped.map((item) => item.pid)
      .sort(),
    manualGroup.portals.map((item) => item.pid).sort(),
  );
  for (const session of manualGroup.portals) await stopped(session);
  await alive(sibling);
});

test('init next retains the custom catalogue and checkout', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'catalogue controls', 'custom.json');
  await work.writeCatalogue(config, { all: true });
  const init = await work.run(['mirage', 'init', '--config', config, '--repo', work.alternate, '--json']);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const [nextArgs] = hintCommands(JSON.parse(init.stdout).next).commands;
  assert.ok(nextArgs.includes(config) && nextArgs.includes(work.alternate));
  assert.deepEqual(nextArgs.slice(-2), ['--portals', 'all']);
});

test('catalogue-all exact batch retains the selected state override', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'catalogue controls', 'custom.json');
  const other = path.join(path.dirname(config), 'unrelated.json');
  await work.writeCatalogue(config, { all: true });
  await work.writeCatalogue(other);
  const sibling = await work.start(['--config', other, '--repo', work.alternate, '--port', '0']);
  const state = path.join(work.directory, 'selected override.json');
  const selected = await work.start(['--config', config, '--repo', work.alternate, '--state', state, '--port', '0']);
  const human = await work.run([
    'mirage',
    'start',
    '--config',
    config,
    '--repo',
    work.alternate,
    '--state',
    state,
    '--port',
    '0',
  ]);
  assert.equal(human.status, 0, human.stderr);
  assert.equal(/^Stop:\s+(.+)$/m.exec(human.stdout)?.[1], selected.stop);
  await work.replay(selected.stop);
  for (const session of selected.portals) await stopped(session);
  await alive(sibling);
});

async function editedPowerPages(t) {
  const work = await workspace(t);
  const config = path.join(work.directory, 'catalogue controls', 'custom.json');
  await work.writeCatalogue(config);
  const edit = async () => {
    const document = JSON.parse(await fs.readFile(config, 'utf8'));
    document.sites.first.mirage.sourceMaps = false;
    document.sites.first.mirage.port = 65530;
    await fs.writeFile(config, JSON.stringify(document));
  };
  // Both launches follow the same edit and select different states: independent.
  const startPair = () =>
    Promise.all(
      [path.join(work.directory, 'shared state.json'), path.join(work.directory, 'other state.json')].map((file) =>
        work.start(['--config', config, '--repo', work.alternate, '--state', file, '--port', '0']),
      ),
    );
  return { work, config, edit, startPair };
}

test('a single Power Pages hint retains its repo and assigned state after configuration edits', async (t) => {
  const { work, config, edit, startPair } = await editedPowerPages(t);
  // The first launch keeps its own state file: it stays live until its replayed hint stops it, and the
  // pair below must not start on a state file that a live runtime with other settings owns.
  const first = await work.start([
    '--config',
    config,
    '--repo',
    work.alternate,
    '--state',
    path.join(work.directory, 'first state.json'),
    '--port',
    '0',
  ]);
  await edit();
  const [sameState, otherState] = await startPair();
  assert.ok(first.stop, 'the first launch reports the hint that is replayed');
  await work.replay(first.stop);
  await stopped(first);
  await alive(sameState);
  await alive(otherState);
});

// The edits a developer makes while a runtime runs; each could change what the site or project selects.
const SITE_EDITS = {
  'the runtime kind': (site) => (site.mirage.runtime = { kind: 'dataverse-api' }),
  'a Mirage-only site': (site) => {
    site.mirage.runtime = { kind: 'dataverse-api' };
    delete site.source;
    delete site.environments;
  },
  'the source folder': (site) => (site.source = 'moved'),
  'the startup profiles': (site) => (site.mirage.profiles = { other: {} }),
  'a project with one portal': (site, { single }) => (site.mirage.project = single),
  'a project with several portals': (site, { several }) => (site.mirage.project = several),
};

for (const [name, change] of Object.entries(SITE_EDITS))
  test(`the short stop command stops exactly its runtime after an edit of the site: ${name}`, async (t) => {
    const work = await workspace(t);
    const config = path.join(work.directory, 'catalogue controls', 'custom.json');
    await work.writeCatalogue(config, { all: true });
    const document = JSON.parse(await fs.readFile(config, 'utf8'));
    document.portals = 'selected';
    await fs.writeFile(config, JSON.stringify(document));
    const portals = (...ids) => ids.map((id) => ({ id, path: path.join(work.alternate, 'portal') }));
    const projects = { single: path.join(work.directory, 'one.json'), several: path.join(work.directory, 'two.json') };
    await fs.writeFile(projects.single, JSON.stringify({ version: 2, defaultPortal: 'a', portals: portals('a') }));
    await fs.writeFile(
      projects.several,
      JSON.stringify({ version: 2, defaultPortal: 'a', portals: portals('a', 'b') }),
    );
    const start = (site, ...more) => work.start(['--config', config, '--site', site, '--port', '0', ...more]);
    const [target, sibling, second] = await Promise.all([
      start('first'),
      start('first', '--state', path.join(work.directory, 'sibling state.json')),
      start('second'),
    ]);
    const { commands } = hintCommands(target.stop);
    assert.deepEqual(commands, [
      ['mirage', 'stop', '--config', config, '--site', 'first', '--port', new URL(target.url).port],
    ]);
    change(document.sites.first, projects);
    await fs.writeFile(config, JSON.stringify(document));

    // A selector that contradicts the record, or the port of another site's runtime, selects nothing.
    const stopArgs = commands[0].slice(0, -1);
    const refused = [
      [...commands[0], '--runtime', 'model-driven'],
      [...commands[0], '--state', path.join(work.directory, 'sibling state.json')],
      [...commands[0], '--source', path.join(work.alternate, 'elsewhere')],
      [...stopArgs, new URL(second.url).port],
    ];
    for (const argv of refused) {
      const result = await work.run([...argv, '--json']);
      assert.deepEqual(JSON.parse(result.stdout).stopped ?? [], [], argv.join(' '));
    }
    await alive(target);

    const [replayed] = await work.replay(target.stop);
    assert.match(replayed.stdout, /^Stopped 1 toolkit-owned/);
    assert.ok(replayed.stdout.includes(`stopped ${target.url}`), replayed.stdout);
    await stopped(target);
    await alive(sibling);
    await alive(second);
  });

test('the short stop command of a project stops its runtime after the runtime kind of the project was edited', async (t) => {
  const work = await workspace(t);
  const project = path.join(work.directory, 'organization.json');
  const write = (kind) => fs.writeFile(project, JSON.stringify({ version: 2, runtime: { kind }, solutions: [] }));
  await write('model-driven');
  const target = await work.start(['--project', project, '--port', '0']);
  assert.deepEqual(hintCommands(target.stop).commands, [
    ['mirage', 'stop', '--project', project, '--port', new URL(target.url).port],
  ]);
  await write('dataverse-api');
  await work.replay(target.stop);
  await stopped(target);
});

test('a broad site stop after configuration edits stops every runtime of that repo and site', async (t) => {
  const { work, config, edit, startPair } = await editedPowerPages(t);
  await edit();
  const [sameState, otherState] = await startPair();
  const broad = await work.run([
    'mirage',
    'stop',
    '--config',
    config,
    '--repo',
    work.alternate,
    '--site',
    'first',
    '--json',
  ]);
  assert.equal(broad.status, 0, broad.stdout + broad.stderr);
  assert.deepEqual(
    JSON.parse(broad.stdout)
      .stopped.map((item) => item.pid)
      .sort(),
    [sameState.pid, otherState.pid].sort(),
  );
  await stopped(sameState);
  await stopped(otherState);
});

// @test-kind tooling: the in-process host holds a reserved port pair until its runtime doubles adopt it
test('a reserved pair cannot be taken between reservation and start', async (t) => {
  const { work, config, project } = await multiProject(t);
  const base = await work.host.reservePair();
  await assert.rejects(
    new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(base, '127.0.0.1', () => probe.close(() => resolve()));
    }),
    { code: 'EADDRINUSE' },
  );
  const started = await work.start(['--config', config, '--project', project, '--port', String(base)]);
  assert.deepEqual(
    started.portals.map((session) => Number(new URL(session.url).port)).sort((a, b) => a - b),
    [base, base + 1],
  );
  await work.replay(started.stop);
  for (const session of started.portals) await stopped(session);
});
