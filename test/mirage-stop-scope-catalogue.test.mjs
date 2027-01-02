// @test-kind contract: scoped stop commands preserve ownership and report stopped project processes
// Catalogue site/portal scope: shared IDs and runtime dispatch never broaden a stop, and legacy
// ownership records without a catalogue marker require exact selectors.
//
// Which record a stop selects is decided by the command from its configuration and the ownership records, so the
// commands run in this process against runtime doubles (test/helpers/mirage-in-process.mjs): no scenario here
// depends on a runtime being an operating-system process.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { miragePaths } from '../lense/commands/mirage.mjs';
import { listenerPort } from '../lense/stop-command.mjs';
import { workspace, alive, stopped } from './helpers/mirage-in-process.mjs';

/**
 * A workspace whose catalogue names two sites over one two-portal project, so the launches of both sites share every
 * ID but the catalogue site. Each test below starts its own runtimes in it.
 */
async function sharedProjectCatalogue(t) {
  const work = await workspace(t);
  const config = path.join(work.directory, 'catalogue controls', 'shared.json');
  const project = path.join(work.directory, 'external projects', 'shared.json');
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
  await work.writeCatalogue(config, { all: true, project });
  const catalogue = JSON.parse(await fs.readFile(config, 'utf8'));
  catalogue.portals = 'selected';
  await fs.writeFile(config, JSON.stringify(catalogue));
  const firstArgs = ['--config', config, '--site', 'first', '--project', project, '--portal', 'first', '--port', '0'];
  const secondArgs = [
    '--config',
    config,
    '--site',
    'second',
    '--project',
    project,
    '--portal',
    'second',
    '--port',
    '0',
  ];
  const broadArgs = ['mirage', 'stop', '--config', config, '--site', 'first', '--project', project, '--json'];
  const paths = miragePaths({ stateDir: path.join(path.dirname(config), '.paqvilo') });
  return { work, config, project, catalogue, firstArgs, secondArgs, broadArgs, paths };
}

test('catalogue site/portal ID collisions never broaden project stop', async (t) => {
  const { work, firstArgs, secondArgs, broadArgs } = await sharedProjectCatalogue(t);
  // Different catalogue sites and portals: independent launches.
  const [first, second] = await Promise.all([work.start(firstArgs), work.start(secondArgs)]);
  const reused = await work.start(firstArgs);
  assert.equal(reused.pid, first.pid);
  assert.equal(reused.started, false);
  const wrongSite = await work.run([
    ...broadArgs,
    '--portal',
    'second',
    '--state',
    second.stateFile,
    '--port',
    listenerPort(second.url),
  ]);
  assert.equal(wrongSite.status, 2, wrongSite.stdout + wrongSite.stderr);
  assert.equal(JSON.parse(wrongSite.stdout).errors[0].code, 'MIRAGE_STOP_PORT_IN_USE');
  assert.deepEqual(
    JSON.parse(wrongSite.stdout).stopped,
    [],
    'exact selectors never bypass a marked catalogue-site mismatch',
  );
  await alive(second);
  const modern = await work.run(broadArgs);
  assert.equal(modern.status, 0, modern.stdout + modern.stderr);
  assert.deepEqual(
    JSON.parse(modern.stdout).stopped.map(({ pid }) => pid),
    [first.pid],
  );
  await alive(second);
  const restarted = await work.start(firstArgs);
  assert.notEqual(restarted.pid, first.pid, 'the stopped site starts again on its state file');
  assert.equal(restarted.started, true);
});

test('ambiguous legacy records require exact selectors until the catalogue names one site', async (t) => {
  const { work, config, project, catalogue, firstArgs, secondArgs, broadArgs, paths } = await sharedProjectCatalogue(t);
  const [legacy, second] = await Promise.all([work.start(firstArgs), work.start(secondArgs)]);
  const records = JSON.parse(await fs.readFile(paths.ownershipFile, 'utf8'));
  for (const entry of records.sessions) {
    delete entry.identity.scope.version;
    delete entry.identity.scope.catalogueSite;
  }
  await fs.writeFile(paths.ownershipFile, JSON.stringify(records));
  // The legacy runtime is alive on the first portal's state file, so this start uses its own.
  const modernAfterLegacy = await work.start([...firstArgs, '--state', path.join(work.directory, 'modern state.json')]);
  assert.notEqual(modernAfterLegacy.pid, legacy.pid, 'markerless scope cannot satisfy the new identity for reuse');
  assert.equal(modernAfterLegacy.started, true);
  const ambiguous = await work.run(broadArgs);
  assert.equal(ambiguous.status, 1, ambiguous.stdout + ambiguous.stderr);
  assert.match(JSON.parse(ambiguous.stdout).error.message, /legacy.*ownership.*ambiguous/i);
  const requestedZero = await work.run([...broadArgs, '--state', legacy.stateFile, '--port', '0']);
  assert.equal(requestedZero.status, 1, requestedZero.stdout + requestedZero.stderr);
  assert.match(JSON.parse(requestedZero.stdout).error.message, /legacy.*ownership.*ambiguous/i);
  await alive(legacy);
  await alive(modernAfterLegacy);
  await alive(second);
  // The record was rewritten after the hint was printed: a legacy record takes its exact state file and port.
  const exactLegacy = await work.run([...broadArgs, '--state', legacy.stateFile, '--port', listenerPort(legacy.url)]);
  assert.equal(exactLegacy.status, 0, exactLegacy.stdout + exactLegacy.stderr);
  await stopped(legacy);
  await work.replay(modernAfterLegacy.stop);
  await stopped(modernAfterLegacy);
  await alive(second);
  const oneSite = structuredClone(catalogue);
  delete oneSite.sites.first;
  oneSite.defaultSite = 'second';
  await fs.writeFile(config, JSON.stringify(oneSite));
  const unambiguous = await work.run([
    'mirage',
    'stop',
    '--config',
    config,
    '--site',
    'second',
    '--project',
    project,
    '--json',
  ]);
  assert.equal(unambiguous.status, 0, unambiguous.stdout + unambiguous.stderr);
  assert.deepEqual(
    JSON.parse(unambiguous.stdout).stopped.map(({ pid }) => pid),
    [second.pid],
  );
  await stopped(second);
});

test('a legacy record of a project override on another catalogue site stays ambiguous', async (t) => {
  const { work, config, project, catalogue, broadArgs, paths } = await sharedProjectCatalogue(t);
  const overridden = structuredClone(catalogue);
  delete overridden.sites.second.mirage.project;
  await fs.writeFile(config, JSON.stringify(overridden));
  const override = await work.start([
    '--config',
    config,
    '--site',
    'second',
    '--project',
    project,
    '--portal',
    'first',
    '--port',
    '0',
  ]);
  const overriddenRecords = JSON.parse(await fs.readFile(paths.ownershipFile, 'utf8'));
  const legacyOverride = overriddenRecords.sessions.find(({ pid }) => pid === override.pid);
  delete legacyOverride.identity.scope.version;
  delete legacyOverride.identity.scope.catalogueSite;
  legacyOverride.identity.scope.siteName = 'first';
  await fs.writeFile(paths.ownershipFile, JSON.stringify(overriddenRecords));
  const stillAmbiguous = await work.run(broadArgs);
  assert.equal(stillAmbiguous.status, 1, stillAmbiguous.stdout + stillAmbiguous.stderr);
  assert.match(JSON.parse(stillAmbiguous.stdout).error.message, /legacy.*ownership.*ambiguous/i);
  await alive(override);
  // The record was rewritten after the hint was printed: a legacy record takes its exact state file and port.
  const exact = await work.run([
    ...['mirage', 'stop', '--config', config, '--site', 'second', '--project', project, '--portal', 'first'],
    ...['--state', override.stateFile, '--port', listenerPort(override.url), '--json'],
  ]);
  assert.equal(exact.status, 0, exact.stdout + exact.stderr);
  await stopped(override);
});

test('standalone catalogue scope survives inferred/explicit runtime dispatch independently of its ownership store', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'catalogue controls', 'shared.json');
  const project = path.join(work.directory, 'external projects', 'standalone.json');
  await fs.mkdir(path.dirname(project), { recursive: true });
  await fs.writeFile(project, JSON.stringify({ version: 2, runtime: { kind: 'model-driven' }, solutions: [] }));
  await work.writeCatalogue(config, { all: true, project });
  const catalogue = JSON.parse(await fs.readFile(config, 'utf8'));
  catalogue.portals = 'selected';
  await fs.writeFile(config, JSON.stringify(catalogue));
  const elsewhere = path.join(work.directory, 'different hint cwd');
  await fs.mkdir(elsewhere);
  for (const runtime of [[], ['--runtime', 'model-driven']]) {
    // Both sites run the same standalone project. The second site keeps its own state file, since a
    // live runtime on the first's default state file would refuse a start with other settings.
    const site = (name, state = []) =>
      work.start(['--config', config, '--site', name, '--project', project, ...runtime, ...state, '--port', '0']);
    const first = await site('first');
    const second = await site('second', ['--state', path.join(work.directory, 'second state.json')]);
    const ownershipCwd = runtime.length ? work.cwd : path.dirname(config);
    const stop = [
      'mirage',
      'stop',
      '--config',
      config,
      '--site',
      'first',
      '--project',
      project,
      '--runtime',
      'model-driven',
      '--json',
    ];
    const wrong = await work.run(
      [...stop, '--state', second.stateFile, '--port', listenerPort(second.url)],
      ownershipCwd,
    );
    assert.equal(wrong.status, 2, wrong.stdout + wrong.stderr);
    assert.equal(JSON.parse(wrong.stdout).errors[0].code, 'MIRAGE_STOP_PORT_IN_USE');
    assert.deepEqual(JSON.parse(wrong.stdout).stopped, []);
    await alive(first);
    await alive(second);
    const broad = await work.run(stop, ownershipCwd);
    assert.equal(broad.status, 0, broad.stdout + broad.stderr);
    assert.deepEqual(
      JSON.parse(broad.stdout).stopped.map(({ pid }) => pid),
      [first.pid],
    );
    await stopped(first);
    await alive(second);
    await work.replay(second.stop, elsewhere);
    await stopped(second);
  }
  const invalid = await work.run([
    'mirage',
    'start',
    '--config',
    config,
    '--site',
    'not-configured',
    '--project',
    project,
    '--runtime',
    'model-driven',
    '--port',
    '0',
    '--json',
  ]);
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
  assert.match(JSON.parse(invalid.stdout).error.message, /Unknown Mirage configuration 'not-configured'/);
});

// @test-kind contract: stop selects the runtimes recorded for a removed catalogue exactly as status lists them
test('a removed catalogue still stops the runtime recorded for it, as status lists it', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'removed catalogue', 'paqvilo.config.yml');
  await work.writeCatalogue(config);
  const started = await work.start(['--config', config, '--site', 'first', '--port', '0']);
  await fs.rename(config, config + '.away');
  const listed = await work.run(['mirage', 'status', '--config', config, '--json']);
  assert.equal(listed.status, 0, listed.stdout + listed.stderr);
  assert.deepEqual(
    JSON.parse(listed.stdout).sessions.map(({ pid }) => pid),
    [started.pid],
  );
  // The printed command's own --state and --port narrow the selection: another listener port selects nothing. The port is
  // held by a server that is no Mirage: a number that is only assumed free can be the runtime of another test, which the
  // stop names with MIRAGE_STOP_PORT_IN_USE.
  const holder = http.createServer((_req, res) => res.writeHead(404).end());
  t.after(() => holder.close());
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  const other = await work.run([
    'mirage',
    'stop',
    '--config',
    config,
    '--site',
    'first',
    '--port',
    String(holder.address().port),
    '--json',
  ]);
  assert.equal(other.status, 0, other.stdout + other.stderr);
  assert.deepEqual(JSON.parse(other.stdout).stopped, []);
  await alive(started);
  const stop = await work.run(['mirage', 'stop', '--config', config, '--site', 'first', '--json']);
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  const report = JSON.parse(stop.stdout);
  assert.deepEqual(
    report.stopped.map(({ pid, url }) => [pid, url]),
    [[started.pid, started.url]],
  );
  assert.match(report.message, /^Stopped 1 toolkit-owned Mirage session\(s\) for the removed catalogue /);
  await stopped(started);
});

// @test-kind contract: a runtime without an ownership record is labelled foreground and named by stop, never signalled
test('stop names a foreground runtime that status lists and leaves it running', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'foreground', 'paqvilo.config.yml');
  await work.writeCatalogue(config);
  const started = await work.start(['--config', config, '--site', 'first', '--port', '0']);
  // A foreground `mirage serve` publishes its discovery record and no ownership record: drop the record start wrote.
  const paths = miragePaths({ stateDir: path.join(path.dirname(config), '.paqvilo') });
  await fs.writeFile(paths.ownershipFile, JSON.stringify({ version: 1, sessions: [] }));
  const listed = await work.run(['mirage', 'status', '--config', config, '--site', 'first']);
  assert.equal(listed.status, 0, listed.stdout + listed.stderr);
  assert.match(listed.stdout, /^ready · foreground {2}\[first\] {2}http:/m);
  for (const json of [false, true]) {
    const stop = await work.run(['mirage', 'stop', '--config', config, '--site', 'first', ...(json ? ['--json'] : [])]);
    assert.equal(stop.status, 0, stop.stdout + stop.stderr);
    const sentence = `1 foreground runtime is not stopped by stop: ${started.url} (pid ${started.pid}); press Ctrl+C in its terminal.`;
    if (json) {
      const report = JSON.parse(stop.stdout);
      assert.deepEqual(report.stopped, []);
      assert.deepEqual(report.foreground, [{ pid: started.pid, url: started.url }]);
      assert.ok(report.message.endsWith(sentence), report.message);
    } else assert.ok(stop.stdout.includes(sentence), stop.stdout);
  }
  await alive(started);
});
