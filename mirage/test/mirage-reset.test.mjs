// @test-kind contract: paqvilo mirage reset and resetState (mirage/docs/state-storage.md, "Reset a state")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { paqviloCommand } from '../../lense/command-hint.mjs';
import { contosoCatalogue, smallPortal } from '../../test/helpers/small-portal.mjs';
import { copyState, resetState } from '../api.mjs';
import { createSimulator } from '../server.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';

const ID = '00000000-0000-4000-8000-000000000001';
const SHELL = { snippetCompositions: [{ parentName: 'Sample' }] };
const exists = (file) =>
  fs.access(file).then(
    () => true,
    () => false,
  );
const initial = {
  mappings: { x_item: { entitySet: 'x_items', idColumn: 'x_itemid', nameColumn: 'x_name' } },
  tables: { x_item: [{ x_itemid: ID, x_name: 'Seeded' }] },
};

/** A site whose state holds a changed record and a captured page shell; its runtimes close before the folder goes. */
async function site(t, { runtime } = {}) {
  const portal = smallPortal(t, { catalogue: contosoCatalogue(runtime ? { runtime } : {}) });
  const kind = runtime?.kind;
  const stateFile = portal.file(`.paqvilo/simulator/${kind ? kind : 'contoso'}/state.json`);
  const start = async () => {
    const sim = await createSimulator({
      ...(runtime ? { runtime } : { sourceDir: portal.file('portal') }),
      stateFile,
      watch: false,
      port: 0,
      initial: structuredClone(initial),
    });
    return ownedClose(t, sim);
  };
  const sim = await start();
  await sim.store.transact(() => {
    sim.store.state.tables.x_item[0].x_name = 'Changed';
    sim.store.state.simulator.shellProfile = structuredClone(SHELL);
  });
  return { ...portal, stateFile, start, sim };
}
const nameOf = (sim) => sim.store.state.tables.x_item[0].x_name;

test('a state that no runtime holds is cleared, and the next start seeds it again with the captured page shell', async (t) => {
  const { stateFile, start, sim } = await site(t);
  await sim.close();
  const bytes = path.join(path.dirname(stateFile), 'blobs', 'objects', 'a'.repeat(64));
  const evidence = path.join(path.dirname(stateFile), 'evidence', 'one.json');
  for (const file of [bytes, evidence]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'x');
  }

  const planned = await resetState({ stateFile, dryRun: true });
  assert.equal(planned.rows.x_item, 1);
  assert.deepEqual(
    planned.cleared.map(({ file }) => path.basename(file)),
    ['state.json', 'blobs'],
  );
  assert.ok((await exists(stateFile)) && (await exists(bytes)), 'a dry run changes nothing');
  assert.equal(await exists(`${stateFile}.reset.json`), false);

  const done = await resetState({ stateFile });
  assert.deepEqual({ ...done, dryRun: true }, planned);
  assert.deepEqual([await exists(stateFile), await exists(bytes), await exists(evidence)], [false, false, true]);

  const again = await start();
  assert.equal(nameOf(again), 'Seeded');
  assert.deepEqual(again.store.state.simulator.shellProfile, SHELL);
  await again.close();
  assert.equal(await exists(`${stateFile}.reset.json`), false, 'the note goes with the start that used it');
});

test('a state of an earlier release is refused by a start and cleared whole by a reset, which says so', async (t) => {
  const { stateFile, start, sim, hosted } = await site(t);
  await sim.close();
  await fs.writeFile(
    stateFile,
    JSON.stringify({ version: 1, ...structuredClone(initial), simulator: { scenarios: [] } }),
  );
  await assert.rejects(start(), { code: 'StateVersion' });
  const planned = await resetState({ stateFile, dryRun: true });
  assert.deepEqual([planned.earlierState, planned.rows], [true, {}]);
  assert.equal(await exists(stateFile), true, 'a dry run changes nothing');

  const done = await hosted('mirage', 'reset', '--site', 'contoso');
  assert.equal(done.status, 0, done.stderr);
  assert.match(
    done.stdout,
    /An earlier Paqvilo wrote this state.*scenarios, Dataverse registrations, users and .* go too/,
  );
  assert.deepEqual([await exists(stateFile), await exists(`${stateFile}.reset.json`)], [false, false]);
  assert.equal(nameOf(await start()), 'Seeded');
});

const earlierState = () =>
  JSON.stringify({
    version: 1,
    ...structuredClone(initial),
    simulator: { shellProfile: SHELL, scenarios: [] },
  });

test('the refusal of an earlier state names the command that clears this state, however it was chosen', async (t) => {
  const { hosted, file, write } = smallPortal(t, {
    catalogue: {
      sites: Object.fromEntries(
        ['contoso', 'fabrikam'].map((id) => [
          id,
          { source: 'portal', defaultEnv: 'local', environments: { local: 'http://127.0.0.1:8787' } },
        ]),
      ),
      defaultSite: 'contoso',
    },
  });
  write('project/mirage.json', { version: 2, portals: [{ id: 'main', sourceDir: '../portal' }] });
  const planned = await hosted('mirage', 'reset', '--project', 'project/mirage.json', '--dry-run', '--json');
  const ofProject = path.relative(file('.'), JSON.parse(planned.stdout).stateFile);
  // The state that a reset without an option would clear.
  const good = write('.paqvilo/simulator/contoso/state.json', initial);
  const before = await fs.readFile(good, 'utf8');
  for (const [refused, selection] of [
    ['alternative/old state.json', ['--site', 'contoso', '--state', 'alternative/old state.json']],
    ['.paqvilo/simulator/fabrikam/state.json', ['--site', 'fabrikam']],
    [ofProject, ['--project', 'project/mirage.json']],
  ]) {
    write(refused, earlierState());
    const { status, stderr } = await hosted('mirage', 'dev', ...selection, '--port', '0');
    assert.notEqual(status, 0);
    const [, printed] = /clear this one with: (.+?) \(or pass --state <other file>\)/.exec(stderr) ?? [];
    const [option, chosen] = selection;
    const named = option === '--project' ? file(chosen) : chosen;
    const words = { extra: [option, named, '--state', file(refused)], cwd: file('.') };
    // The environment that `dev` chose for a site is named too.
    assert.equal(printed?.replace(' --env local', ''), paqviloCommand(['mirage', 'reset'], words), stderr);
    const done = await hosted('mirage', 'reset', '--state', file(refused), option, chosen);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(await exists(file(refused)), false, refused);
  }
  assert.equal(await fs.readFile(good, 'utf8'), before, 'the state of the default site is as it was');
});

test('an earlier state that a start or copyState would copy is refused without a word about a reset', async (t) => {
  const { stateFile, file, write } = await site(t);
  const source = write('baseline/state.json', earlierState());
  const refused = (error) => {
    assert.equal(error.code, 'StateVersion');
    assert.ok(error.message.includes(source), error.message);
    assert.match(error.message, /Make it again with this release/);
    assert.doesNotMatch(error.message, /reset|--state/);
    return true;
  };
  await assert.rejects(copyState(source, file('copy/state.json')), refused);
  const seeded = { sourceDir: file('portal'), stateFile: file('seeded/state.json'), seedState: source, port: 0 };
  await assert.rejects(createSimulator({ ...seeded, watch: false }), refused);
  assert.equal(await fs.readFile(source, 'utf8'), earlierState());
  assert.equal(await exists(stateFile), true);
});

test('a reset of an earlier state takes its page shell and the note of a reset before it, and says so', async (t) => {
  const { stateFile, start, sim, hosted } = await site(t);
  await sim.close();
  // This note carries a page shell, which the next start would take over.
  await resetState({ stateFile });
  const note = `${stateFile}.reset.json`;
  await fs.writeFile(stateFile, earlierState());
  const planned = await resetState({ stateFile, dryRun: true });
  assert.ok(planned.cleared.some(({ file }) => file === note));
  assert.equal(await exists(note), true, 'a dry run changes nothing');
  const { stdout } = await hosted('mirage', 'reset', '--site', 'contoso');
  assert.match(stdout, /captured page shell go too.*capture-shell/);
  assert.doesNotMatch(stdout, /Kept:.*page shell/);
  assert.equal(await exists(note), false);
  assert.equal((await start()).store.state.simulator.shellProfile, undefined);
});

test('a reset knows the note of any release as the trace of a state', async (t) => {
  const { stateFile, sim } = await site(t);
  await sim.close();
  await resetState({ stateFile });
  await fs.writeFile(
    `${stateFile}.reset.json`,
    JSON.stringify({ $paqvilo: 'mirage-reset-note', version: 1, tables: {} }),
  );
  const left = path.join(path.dirname(stateFile), 'blobs', 'objects', 'a'.repeat(64));
  await fs.mkdir(path.dirname(left), { recursive: true });
  await fs.writeFile(left, 'x');
  await resetState({ stateFile });
  assert.equal(await exists(left), false);
});

test('an interrupted write to pack files in an earlier state has a way out that works', async (t) => {
  const { stateFile, start, sim } = await site(t);
  await sim.close();
  await fs.writeFile(stateFile, earlierState());
  const token = '11111111-1111-4111-8111-111111111111';
  const journal = `${stateFile}.pack-transaction.json`;
  const backup = `${stateFile}.paqvilo-${token}.bak`;
  const entry = { file: stateFile, temp: `${stateFile}.paqvilo-${token}.tmp`, backup };
  await fs.writeFile(journal, JSON.stringify({ version: 1, token, phase: 'prepared', entries: [entry] }));
  await fs.writeFile(backup, earlierState());
  const files = (await fs.readdir(path.dirname(stateFile))).sort();
  await assert.rejects(resetState({ stateFile }), (error) => {
    assert.equal(error.code, 'PersistenceRecoveryRequired');
    assert.match(error.message, /an earlier Paqvilo.*release that wrote it, which completes the write, then reset/);
    assert.doesNotMatch(error.message, /Start the runtime once/);
    assert.ok(error.message.includes(journal) && error.message.includes(backup), error.message);
    assert.ok(!error.message.includes(entry.temp), 'a file that is not there is not named');
    return true;
  });
  assert.deepEqual((await fs.readdir(path.dirname(stateFile))).sort(), files, 'nothing was deleted');
  for (const file of [journal, backup]) await fs.rm(file);
  assert.equal((await resetState({ stateFile })).earlierState, true);
  assert.equal(nameOf(await start()), 'Seeded');
});

test('the note of a reset by an earlier release is refused with the way out', async (t) => {
  const { stateFile, start, sim } = await site(t);
  await sim.close();
  await resetState({ stateFile });
  const note = `${stateFile}.reset.json`;
  await fs.writeFile(note, JSON.stringify({ ...JSON.parse(await fs.readFile(note, 'utf8')), version: 1 }));
  await assert.rejects(start(), {
    code: 'StateFileInvalid',
    message: /of another release .*Delete it to start without it/,
  });
  await fs.rm(note);
  assert.equal(nameOf(await start()), 'Seeded');
});

test('a start takes no other state for the note of a reset, and leaves it as it is', async (t) => {
  const { stateFile, start, sim } = await site(t);
  await sim.close();
  const second = `${stateFile}.reset.json`;
  await fs.rename(stateFile, second);
  const before = await fs.readFile(second);
  await assert.rejects(start(), (error) => {
    assert.equal(error.code, 'ResetNoteTaken');
    assert.ok(error.message.includes(second), error.message);
    return true;
  });
  assert.deepEqual(await fs.readFile(second), before);
  await fs.rename(second, `${stateFile}.second`);
  assert.equal(nameOf(await start()), 'Seeded');
});

test('the command refuses a reset whose note would replace another state, and names it', async (t) => {
  const { stateFile, sim, hosted } = await site(t);
  await sim.close();
  const second = `${stateFile}.reset.json`;
  await fs.copyFile(stateFile, second);
  const before = await Promise.all([stateFile, second].map((file) => fs.readFile(file)));
  for (const options of [['--dry-run'], []]) {
    const refused = await hosted('mirage', 'reset', '--site', 'contoso', ...options, '--json');
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    const { error } = JSON.parse(refused.stdout);
    assert.equal(error.code, 'ResetNoteTaken');
    assert.ok(error.message.includes(second), error.message);
  }
  assert.deepEqual(await Promise.all([stateFile, second].map((file) => fs.readFile(file))), before);
});

test('two resets before a start keep the captured page shell, and a site without a state has nothing to reset', async (t) => {
  const { stateFile, start, sim, hosted } = await site(t);
  await sim.close();
  await resetState({ stateFile });
  assert.deepEqual((await resetState({ stateFile })).cleared, []);
  const again = await start();
  assert.deepEqual(again.store.state.simulator.shellProfile, SHELL);
  await again.close();
  await fs.rm(path.dirname(stateFile), { recursive: true });
  const nothing = await hosted('mirage', 'reset', '--site', 'contoso');
  assert.equal(nothing.status, 0, nothing.stderr);
  assert.match(nothing.stdout, /nothing to reset/);
});

test('file contents stay while another state file of the folder uses them', async (t) => {
  const { stateFile, sim } = await site(t);
  await sim.close();
  const folder = path.dirname(stateFile);
  await fs.mkdir(path.join(folder, 'blobs'), { recursive: true });
  await fs.copyFile(stateFile, path.join(folder, 'other.json'));
  const { cleared, kept } = await resetState({ stateFile });
  assert.deepEqual(
    [cleared, kept].map((list) => list.map(({ file }) => path.basename(file))),
    [['state.json'], ['blobs']],
  );
});

test('the command resets a running portal runtime in place and keeps its captured page shell', async (t) => {
  const { hosted, sim, stateFile } = await site(t);
  const planned = await hosted('mirage', 'reset', '--site', 'contoso', '--dry-run', '--json');
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  assert.equal(JSON.parse(planned.stdout).via, 'runtime');
  assert.equal(nameOf(sim), 'Changed');
  const done = await hosted('mirage', 'reset', '--site', 'contoso', '--json');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  const report = JSON.parse(done.stdout);
  assert.deepEqual([report.ok, report.via, report.stateFile, report.dryRun], [true, 'runtime', stateFile, false]);
  assert.equal(nameOf(sim), 'Seeded');
  assert.deepEqual(sim.store.state.simulator.shellProfile, SHELL);
  await assert.rejects(resetState({ stateFile }), { code: 'StateFileInUse' });
});

test('the reset of the administration still clears the page shell unless it is asked to keep it', async (t) => {
  const { sim } = await site(t);
  const reset = (query = '') =>
    fetch(`${sim.url}/_sim/api/reset${query}`, { method: 'POST', headers: { 'x-sim-csrf': sim.csrf } });
  assert.ok((await reset('?keepCaptures=true')).ok);
  assert.deepEqual(sim.store.state.simulator.shellProfile, SHELL);
  assert.ok((await reset()).ok);
  assert.notDeepEqual(sim.store.state.simulator.shellProfile, SHELL);
});

test('a running standalone runtime refuses the command and keeps its data', async (t) => {
  const { hosted, sim } = await site(t, { runtime: { kind: 'dataverse-api' } });
  const refused = await hosted('mirage', 'reset', '--site', 'contoso', '--json');
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  const { error } = JSON.parse(refused.stdout);
  assert.match(error.message, /A running dataverse-api runtime cannot be reset\. Stop it, then reset\./);
  assert.equal(nameOf(sim), 'Changed');
});
