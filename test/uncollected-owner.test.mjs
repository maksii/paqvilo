// @test-kind contract: a lock, claim or record whose owner has ended but was never collected by its parent holds nothing
//
// A container whose first process collects nothing keeps every killed orphan as a zombie: it answers signal 0 and keeps
// its start time until the container ends. Here a stopped parent holds a real process in that state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { discoveryOwnerGone } from '../lense/agent-discovery.mjs';
import { profileLockPresent } from '../lense/browser.mjs';
import { discoveries, miragePaths, ownedSessions, start, updateOwnedSessions } from '../lense/commands/mirage.mjs';
import { lockHolder } from '../lense/mirage-ownership.mjs';
import { isAlive, lockHost, processIdentity } from '../lense/process-identity.mjs';
import { previewOperation } from '../lense/setup/preview.mjs';
import { assertOfflineState } from '../mirage/lib/offline-state.mjs';
import { collectRecordGarbage } from '../mirage/lib/record-file-lease.mjs';
import { releaseWriterLock, takeWriterLock } from '../mirage/lib/transactional-files.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { leaseMemberAlive } from '../scripts/ci-workspace-lease.mjs';
import { tempDir } from './fixture.mjs';
import { recordedSettings } from './helpers/recorded-settings.mjs';
import {
  answersSignals,
  judgeAsOnLinux,
  SKIP_UNCOLLECTED,
  statLine,
  uncollectedProcess,
} from './helpers/process-state.mjs';

async function fixture(t) {
  const root = await tempDir('paq-uncollected-owner-');
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const owner = await uncollectedProcess(t);
  await owner.stopParent();
  judgeAsOnLinux(t);
  const paths = miragePaths({ stateDir: root });
  await fs.mkdir(paths.discoveryRoot, { recursive: true });
  return { root, owner, paths, discovery: path.join(paths.discoveryRoot, `session-${owner.pid}.json`) };
}

test(
  'a start takes the state file of a killed runtime that nobody has collected',
  { skip: SKIP_UNCOLLECTED },
  async (t) => {
    // What a start of this site records as its settings: a record without them matches no start.
    const recorded = await recordedSettings(t, { runtime: { kind: 'model-driven' }, siteName: 'invented' });
    const { root, owner, paths, discovery } = await fixture(t);
    const stateFile = path.join(root, 'state.json');
    const settings = {
      stateFile,
      runtime: { kind: 'model-driven' },
      solutionOrder: 'derived',
      solutionRoots: [],
      requestedPort: '0',
      settings: recorded,
      presetMode: 'always',
    };
    await updateOwnedSessions(paths, () => [
      {
        pid: owner.pid,
        processIdentity: 'start of the runtime',
        discovery,
        stateFile,
        identity: settings,
        ready: true,
      },
    ]);
    let spawned = 0;
    const startWithOtherSettings = () =>
      start(
        { stateDir: root, runtime: { kind: 'model-driven' }, siteName: 'invented' },
        { port: '0', state: stateFile, 'preset-mode': 'bootstrap' },
        {
          paths,
          // The system reports the start time of an ended process unchanged.
          identityOf: async (pid) => (pid === owner.pid ? 'start of the runtime' : 'start of the child'),
          spawnRuntime() {
            spawned++;
            return { pid: 2 ** 30, exitCode: 1, killed: false, unref() {}, kill() {} };
          },
        },
      );
    await assert.rejects(startWithOtherSettings(), /already uses state file .+ with different settings/);
    assert.equal(spawned, 0);
    await owner.end();
    await assert.rejects(startWithOtherSettings(), /Mirage exited before it became ready/);
    assert.equal(spawned, 1);
    assert.deepEqual(await ownedSessions(paths), [], 'the record of the killed runtime is dropped');
    assert.ok(answersSignals(owner.pid), 'nobody has collected it');
  },
);

test(
  'locks, claims and records of a killed process that nobody has collected hold nothing',
  { skip: SKIP_UNCOLLECTED },
  async (t) => {
    const { root, owner, paths, discovery } = await fixture(t);
    const { pid } = owner;
    const identity = processIdentity(pid);
    const stateFile = path.join(root, 'state.json');
    const at = (...names) => path.join(root, ...names);
    await fs.writeFile(stateFile, '{}');
    await fs.writeFile(discovery, JSON.stringify({ pid, host: lockHost(), url: 'http://127.0.0.1:1/', stateFile }));
    await fs.writeFile(at('owned.lock'), JSON.stringify({ pid, at: Date.now(), ticks: identity, host: lockHost() }));
    await fs.writeFile(
      at('pack.json.lock'),
      JSON.stringify({ owner: `${pid}:${randomUUID()}`, pid, thread: 0, host: lockHost(), ticks: identity }),
    );
    await fs.mkdir(at('records'));
    await fs.writeFile(at('records', `${pid}-${randomUUID()}.sort`), '');
    await fs.mkdir(at('profile'));
    await fs.symlink(`profile-host-${pid}`, at('profile', 'SingletonLock'));
    await fs.mkdir(at('.paqvilo', 'setup'), { recursive: true });
    await fs.writeFile(
      at('.paqvilo', 'setup', 'preview-operation.json'),
      JSON.stringify({
        action: 'start',
        site: 'api',
        state: 'running',
        step: 'start',
        pid,
        at: new Date().toISOString(),
      }),
    );
    const refused = (promise) =>
      promise.then(
        () => false,
        (error) => /Stop the Mirage using this state/.test(error.message) || assert.fail(error),
      );
    async function writerLockHeld() {
      const taken = await takeWriterLock(at('pack.json'));
      if (taken.busy) return taken.busy.kind === 'live';
      await releaseWriterLock(at('pack.json'), taken);
      return false;
    }
    /** Which of the records count as held by a running process. */
    const held = async () => ({
      stateFile: await refused(assertOfflineState(stateFile, { directory: paths.discoveryRoot })),
      runtimeDiscovery: (await discoveries(paths, { probe: false })).length === 1,
      agentDiscovery: !discoveryOwnerGone({ pid, processStart: identity }, at('agent.json')),
      ownershipLock: !(await lockHolder(at('owned.lock'))).stale,
      writerLock: await writerLockHeld(),
      recordTemporary: (await collectRecordGarbage(at('records'), [])).retained === 1,
      browserProfile: profileLockPresent(at('profile'), { hostname: 'profile-host' }),
      previewOperation: (await previewOperation(at('paqvilo.config.yml'), null)).state === 'running',
      workspaceLease: leaseMemberAlive({ pid, identity }),
    });
    const all = (value) => ({
      stateFile: value,
      runtimeDiscovery: value,
      agentDiscovery: value,
      ownershipLock: value,
      writerLock: value,
      recordTemporary: value,
      browserProfile: value,
      previewOperation: value,
      workspaceLease: value,
    });
    assert.deepEqual(await held(), all(true));
    await owner.end();
    assert.deepEqual(await held(), all(false));
    assert.ok(answersSignals(pid), 'nobody has collected it');
    await assert.rejects(fs.access(discovery), { code: 'ENOENT' }, 'its discovery file is removed');
  },
);

test('a Linux process counts as ended only once its last thread has ended, and when its state cannot be read it runs', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const { pid } = process;
  let answer;
  t.mock.method(fsSync, 'readFileSync', (file) => {
    assert.equal(file, `/proc/${pid}/stat`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const states = () =>
    [
      ['S', 12],
      ['Z', 3],
      ['Z', 1],
    ].map(([state, threads]) => {
      answer = statLine({ pid, state, threads });
      return isAlive(pid);
    });
  assert.deepEqual(states(), [true, true, false]);
  answer = Object.assign(new Error('Invented hidden process'), { code: 'ENOENT' });
  assert.equal(isAlive(pid), true);
  // A process of another account refuses the signal; its state can be read all the same.
  t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('Invented other account'), { code: 'EPERM' });
  });
  assert.equal(isAlive(pid), true);
  assert.deepEqual(states(), [true, true, false]);
});
