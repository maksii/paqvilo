// @test-kind security: the agent start restricts its discovery file without stopping the process; no file holds the bearer token before only the current user can read it, and an abandoned start leaves nothing behind
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { restrictToCurrentUserAsync } from '../mirage/lib/flow-vault.mjs';
import { prepareOwnedDiscovery, sweepStaleDiscovery } from '../lense/agent-discovery.mjs';
import { tempDirSync } from './fixture.mjs';

const MODULE = new URL('../lense/agent-discovery.mjs', import.meta.url).href;
const TOKEN = 'secret'.repeat(8);
const windows = process.platform === 'win32';
const onWindows = { skip: !windows && 'Windows file permissions' };
const unreadable = (file) =>
  `Other users of this computer may be able to read ${file}: its permissions cannot be changed.`;

function agentsDir(t) {
  const dir = tempDirSync('pp-agent-discovery-start-');
  ownedFixture(t).remove(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return path.join(dir, 'agents');
}

/** The names in the folder and the text of each file: what any reader of the folder could see at this moment. */
const contents = (directory) =>
  Object.fromEntries(
    fs.readdirSync(directory).map((name) => [name, fs.readFileSync(path.join(directory, name), 'utf8')]),
  );

test('the discovery file is written whole under its name, and release removes it', async (t) => {
  const agents = agentsDir(t);
  const file = path.join(agents, 'whole.json');
  const listeners = process.listenerCount('exit');
  const owned = prepareOwnedDiscovery(file);
  t.after(() => owned.release());
  assert.equal(fs.existsSync(file), false, 'the name does not exist before its text is written');
  await owned.write({ token: TOKEN });
  assert.deepEqual(contents(agents), { 'whole.json': JSON.stringify({ token: TOKEN }, null, 2) });
  if (!windows) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await assert.rejects(owned.write({ token: TOKEN }), /released or is already written/);

  // A name that exists is never replaced, and its owner keeps it.
  const second = prepareOwnedDiscovery(file);
  await assert.rejects(second.write({ token: 'other' }), { code: 'EEXIST' });
  second.release();
  assert.deepEqual(contents(agents), { 'whole.json': JSON.stringify({ token: TOKEN }, null, 2) });

  owned.release();
  assert.deepEqual(fs.readdirSync(agents), []);
  assert.equal(process.listenerCount('exit'), listeners, 'the last release removes the process listeners');
  owned.release();
});

test(
  'no file holds the token while the file is being restricted, and only the current user can read it',
  onWindows,
  async (t) => {
    const agents = agentsDir(t);
    const file = path.join(agents, 'gated.json');
    const gate = Promise.withResolvers();
    const asked = [];
    const owned = prepareOwnedDiscovery(file, {
      restrict: async (target) => {
        asked.push(target);
        await gate.promise;
        return restrictToCurrentUserAsync(target);
      },
    });
    t.after(() => owned.release());
    assert.deepEqual(asked, [`${file}.tmp`], 'the restriction starts with the preparation, on the temporary file');
    assert.deepEqual(contents(agents), { 'gated.json.tmp': '' });

    let written = false;
    const writing = owned.write({ token: TOKEN }).then(() => {
      written = true;
    });
    // The write has been asked for and the restriction has not ended: every pending callback of this process runs.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(written, false, 'the write waits for the restriction');
    assert.deepEqual(contents(agents), { 'gated.json.tmp': '' }, 'the token is in no file yet');

    gate.resolve();
    await writing;
    assert.deepEqual(contents(agents), { 'gated.json': JSON.stringify({ token: TOKEN }, null, 2) });
    const icacls = path.join(process.env.SystemRoot, 'System32', 'icacls.exe');
    const entries = execFileSync(icacls, [file], { encoding: 'utf8' })
      .replace(file, '')
      .split(/\r?\n\s*\r?\n/)[0];
    assert.match(entries.trim(), /^[^\r\n]+\\[^\\:\r\n]+:\(F\)$/, 'one entry, not inherited');
  },
);

test('a restriction that fails ends with the file written and says that others may read it', onWindows, async (t) => {
  const agents = agentsDir(t);
  const file = path.join(agents, 'unrestricted.json');
  const { mock } = t.mock.method(console, 'error', () => {});
  const owned = prepareOwnedDiscovery(file, { restrict: () => Promise.reject(new Error('invented refusal')) });
  t.after(() => owned.release());
  await owned.write({ token: TOKEN });
  assert.deepEqual(
    mock.calls.map(({ arguments: [message] }) => message),
    [unreadable(file)],
  );
  assert.deepEqual(contents(agents), { 'unrestricted.json': JSON.stringify({ token: TOKEN }, null, 2) });
});

test(
  'a start that is released before its file is restricted writes no token and leaves no file',
  onWindows,
  async (t) => {
    const agents = agentsDir(t);
    const { mock } = t.mock.method(console, 'error', () => {});
    for (const asked of [false, true]) {
      const file = path.join(agents, `released-${asked}.json`);
      const gate = Promise.withResolvers();
      const owned = prepareOwnedDiscovery(file, { restrict: () => gate.promise });
      const writing = asked ? owned.write({ token: TOKEN }) : null;
      owned.release();
      gate.resolve();
      await assert.rejects(writing ?? owned.write({ token: TOKEN }), /released/);
      assert.deepEqual(fs.readdirSync(agents), [], `write asked for: ${asked}`);
    }
    assert.equal(mock.callCount(), 0, 'a released start is not reported as an unreadable volume');
  },
);

// A process that prepares one discovery file, asks for its text or not, and exits at once.
const ABANDONED = `
import { prepareOwnedDiscovery } from ${JSON.stringify(MODULE)};
const [file, mode] = process.argv.slice(1);
const owned = prepareOwnedDiscovery(file);
if (mode === 'writing') owned.write({ token: ${JSON.stringify(TOKEN)} }).catch(() => {});
process.exit(3);
`;

test('a process that ends while its discovery file is prepared leaves no file behind', async (t) => {
  const agents = agentsDir(t);
  await Promise.all(
    ['prepared', 'writing'].map(async (mode) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', ABANDONED, path.join(agents, `${mode}.json`), mode],
        { stdio: 'ignore', windowsHide: true },
      );
      const [code] = await once(child, 'close');
      assert.equal(code, 3, `${mode}: the owner ended the way the scenario says`);
    }),
  );
  assert.deepEqual(fs.readdirSync(agents), []);
});

// A process that prepares one discovery file, says so, and stays in the restriction until it is killed.
const RESTRICTING = `
import { prepareOwnedDiscovery } from ${JSON.stringify(MODULE)};
prepareOwnedDiscovery(process.argv[1], { restrict: () => new Promise(() => {}) });
process.stdout.write('prepared\\n');
setInterval(() => {}, 1000);
`;

// @test-kind security: a start that was killed while its file was restricted leaves a file that names it; only the file of an owner that is gone is removed, and nothing is removed through a link
test(
  'the next start removes the temporary file of a process that was killed while it restricted it',
  onWindows,
  async (t) => {
    const agents = agentsDir(t);
    const file = path.join(agents, 'killed.json');
    fs.mkdirSync(agents, { recursive: true });
    const child = spawn(process.execPath, ['--input-type=module', '-e', RESTRICTING, file], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    t.after(() => child.kill('SIGKILL'));
    const ended = once(child, 'close');
    child.stdout.setEncoding('utf8');
    let said = '';
    for await (const chunk of child.stdout) {
      said += chunk;
      if (said.includes('prepared\n')) break;
    }
    assert.deepEqual(contents(agents), { 'killed.json.tmp': '' });
    // Its owner runs: the file is its own, however long the restriction takes.
    sweepStaleDiscovery(agents);
    assert.deepEqual(contents(agents), { 'killed.json.tmp': '' });
    // Killed without notice: the process removes nothing, and the next start in the folder does.
    child.kill('SIGKILL');
    await ended;
    assert.deepEqual(contents(agents), { 'killed.json.tmp': '' });
    sweepStaleDiscovery(agents);
    assert.deepEqual(fs.readdirSync(agents), []);
  },
);

// @test-kind security: a temporary file is removed only on the word of the owner it names; a link of that name is neither read nor followed
test('a temporary file without a known owner that is gone stays, and so does a link and what it names', (t) => {
  const agents = agentsDir(t);
  fs.mkdirSync(agents, { recursive: true });
  const NO_PROCESS = 0x7ffffffc;
  const record = (pid) => JSON.stringify({ schemaVersion: 1, pid, processStart: null, token: TOKEN });
  const write = (name, text) => fs.writeFileSync(path.join(agents, name), text);
  // The discovery was written and the process ended before the file got its name.
  write('gone.json.tmp', record(NO_PROCESS));
  write('running.json.tmp', record(process.ppid));
  // Nothing names the owner of an empty file, for example one that an earlier version left.
  write('unnamed.json.tmp', '');
  write('broken.json.tmp', 'not json');
  write('other.json.tmp', JSON.stringify({ pid: NO_PROCESS, note: 'not a discovery file' }));
  write('notes.tmp', record(NO_PROCESS));
  // A folder elsewhere that holds such a file, reached through a link with the name of a temporary file.
  const elsewhere = path.join(path.dirname(agents), 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'kept.json.tmp'), record(NO_PROCESS));
  fs.symlinkSync(elsewhere, path.join(agents, 'linked.json.tmp'), 'junction');
  sweepStaleDiscovery(agents);
  assert.deepEqual(
    fs.readdirSync(agents).sort(),
    [
      'broken.json.tmp',
      'linked.json.tmp',
      'notes.tmp',
      'other.json.tmp',
      'running.json.tmp',
      'unnamed.json.tmp',
    ].sort(),
  );
  assert.deepEqual(fs.readdirSync(elsewhere), ['kept.json.tmp']);
  if (windows) {
    // The record of the owner beside the contents of an empty file decides alone.
    fs.writeFileSync(path.join(agents, 'unnamed.json.tmp:owner'), JSON.stringify({ pid: process.ppid }));
    sweepStaleDiscovery(agents);
    assert.equal(fs.existsSync(path.join(agents, 'unnamed.json.tmp')), true);
    fs.writeFileSync(path.join(agents, 'unnamed.json.tmp:owner'), JSON.stringify({ pid: NO_PROCESS }));
    sweepStaleDiscovery(agents);
    assert.equal(fs.existsSync(path.join(agents, 'unnamed.json.tmp')), false);
  }
});

// @test-kind security: a temporary file is read only as a file of the folder itself; a link to a file elsewhere names nobody, so neither the link nor the file of a gone owner that it names is removed
test('a link to a file with the name of a temporary file names nobody, and the file it names stays', (t) => {
  const agents = agentsDir(t);
  fs.mkdirSync(agents, { recursive: true });
  const NO_PROCESS = 0x7ffffffc;
  const record = JSON.stringify({ schemaVersion: 1, pid: NO_PROCESS, processStart: null, token: TOKEN });
  // Under its own name in the folder, this file of an owner that is gone is removed.
  const elsewhere = path.join(path.dirname(agents), 'elsewhere.json.tmp');
  fs.writeFileSync(elsewhere, record);
  fs.writeFileSync(path.join(agents, 'gone.json.tmp'), record);
  try {
    fs.symlinkSync(elsewhere, path.join(agents, 'linked.json.tmp'), 'file');
  } catch (error) {
    t.skip(`no file link on this host (${error.code})`);
    return;
  }
  sweepStaleDiscovery(agents);
  assert.deepEqual(fs.readdirSync(agents), ['linked.json.tmp']);
  assert.equal(fs.readFileSync(elsewhere, 'utf8'), record);
});
