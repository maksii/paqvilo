// @test-kind tooling: the run folders of the local CodeQL scan: the last one stays for inspection, a scan removes those of ended scans and never one that a live scan owns
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDirSync } from './fixture.mjs';
import { processIdentity } from '../lense/process-identity.mjs';
import { codeqlGate, codeqlLanguages } from '../scripts/codeql.mjs';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';
function checkout(t) {
  const root = tempDirSync('paq-codeql-runs-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}
const runsOf = (root) => path.join(root, '.paqvilo', 'ci', 'codeql-runs');
// The PID of an ended process that no process started meanwhile can get: a number above every PID that Linux (at
// most 4194304), macOS (99999) and Windows give. The system answers for it as for the PID of any process that is gone.
const ENDED_PID = 2 ** 31 - 1;
/** One scan with a stand-in for the CodeQL CLI that writes a database and a SARIF file per language. */
function scan(root, { failing, owners } = {}) {
  const logs = [];
  const run = codeqlGate({
    checkout: root,
    env: {},
    // One CPU: the languages run one after another (codeql-concurrency covers the shared scan).
    cpus: 1,
    executable: async () => path.join(root, 'tools', 'codeql', 'codeql'),
    dismissals: () => new Set(),
    log: (text) => logs.push(text),
    report: () => {},
    owners,
    snapshot(source) {
      fs.writeFileSync(path.join(source, 'invented.mjs'), 'export const invented = 1;\n');
      return 'invented-index';
    },
    execute: async (_command, args) => {
      if (failing === `${args[1]} ${path.basename(args[2]).slice(3)}`) throw new Error('Invented interruption');
      if (args[1] === 'create') {
        fs.mkdirSync(path.join(args[2], 'log'), { recursive: true });
        fs.writeFileSync(path.join(args[2], 'log', 'execute-queries.log'), 'bulk');
      } else {
        const output = args.find((arg) => arg.startsWith('--output=')).slice('--output='.length);
        fs.writeFileSync(output, JSON.stringify({ runs: [{ results: [] }] }));
      }
      return '';
    },
  });
  return run.then(
    (outcome) => ({ work: outcome.work, logs }),
    (failure) => ({ work: /CodeQL evidence: (.*)$/.exec(failure.message)[1], failure, logs }),
  );
}
/** A run folder as a scan of an earlier version left it: no owner record, only its report. */
function legacyRun(root, name, status) {
  const folder = path.join(runsOf(root), name);
  fs.mkdirSync(path.join(folder, 'db-javascript-typescript'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'db-javascript-typescript', 'bulk.bin'), 'bulk');
  fs.writeFileSync(path.join(folder, 'report.json'), JSON.stringify({ version: 1, status }));
  return folder;
}
// A process listing without another scan: what a machine shows when no CodeQL runs.
const idle = { processes: async () => [{ pid: process.pid, startedAt: 0, text: 'node scripts/codeql.mjs' }] };

test('the folder of the last scan stays for inspection and the next scan removes it, never the stored results', async (t) => {
  const root = checkout(t);
  const first = await scan(root);
  assert.equal(first.failure, undefined);
  // What CONTRIBUTING points to after a scan: the report, the SARIF files and the database logs.
  for (const language of codeqlLanguages()) {
    assert.ok(fs.existsSync(path.join(first.work, `${language}.sarif`)));
    assert.ok(fs.existsSync(path.join(first.work, `db-${language}`, 'log', 'execute-queries.log')));
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(first.work, 'report.json'), 'utf8')).status, 'complete');
  assert.deepEqual(fs.readdirSync(runsOf(root)), [path.basename(first.work)]);
  const stored = fs.readdirSync(path.join(root, '.paqvilo', 'ci', 'codeql-results')).sort();
  assert.equal(stored.length, 4, 'a SARIF file and an entry for each reused language');

  const second = await scan(root, { failing: 'create csharp' });
  assert.match(second.failure.message, /Invented interruption/);
  assert.equal(fs.existsSync(first.work), false, 'the ended scan is removed when the next one starts');
  assert.deepEqual(fs.readdirSync(runsOf(root)), [path.basename(second.work)], 'exactly one folder stays');
  assert.equal(JSON.parse(fs.readFileSync(path.join(second.work, 'report.json'), 'utf8')).status, 'failed');
  assert.deepEqual(fs.readdirSync(path.join(root, '.paqvilo', 'ci', 'codeql-results')).sort(), stored);
  assert.ok(second.logs.some((line) => /^\[codeql\] Removed 1 leftover run-\* folder/.test(line)));

  const third = await scan(root);
  assert.deepEqual(fs.readdirSync(runsOf(root)), [path.basename(third.work)], 'a failed scan is removed as well');
});

test('a scan removes the folders of killed scans and keeps the folder of a scan that still runs', async (t) => {
  const root = checkout(t);
  const runs = runsOf(root);
  const dead = ENDED_PID;
  const owned = (name, record) => {
    const folder = legacyRun(root, name, 'running');
    fs.writeFileSync(path.join(folder, 'owner.json'), JSON.stringify(record));
    return folder;
  };
  const killed = owned(`run-${dead}-AbCdEf`, { pid: dead, identity: 'started long ago' });
  const live = owned(`run-${process.pid}-GhIjKl`, { pid: process.pid, identity: processIdentity(process.pid) });
  // Folders of an earlier version carry no record: the PID in the name decides, else the process listing.
  const legacyKilled = legacyRun(root, `run-${dead}-MnOpQr`, 'running');
  const legacyReused = legacyRun(root, `run-${process.pid}-StUvWx`, 'complete');
  // Not a name the scan creates: left alone.
  fs.mkdirSync(path.join(runs, 'notes'));
  fs.writeFileSync(path.join(runs, 'notes', 'triage.md'), 'kept');

  const busy = await scan(root, {
    owners: { processes: async () => [{ pid: 4, startedAt: 0, text: 'node D:\\other\\scripts\\codeql.mjs' }] },
  });
  assert.equal(fs.existsSync(killed), false, 'the folder of the dead owner is gone');
  assert.equal(fs.existsSync(legacyKilled), false, 'and the one whose named process has ended');
  assert.equal(fs.existsSync(live), true, 'the folder of a live owner stays');
  assert.equal(fs.existsSync(legacyReused), true, 'while another scan runs, a folder without a record stays');
  await scan(root, { owners: idle });
  assert.equal(fs.existsSync(legacyReused), false, 'removed once no other scan runs');
  assert.equal(fs.existsSync(busy.work), false);
  assert.equal(fs.readFileSync(path.join(live, 'db-javascript-typescript', 'bulk.bin'), 'utf8'), 'bulk');
  assert.equal(fs.readFileSync(path.join(runs, 'notes', 'triage.md'), 'utf8'), 'kept');
  assert.equal(fs.readdirSync(runs).length, 3, 'the live folder, the notes and the last scan');
});

test('a link among the run folders is removed as a link and its target stays untouched', async (t) => {
  const root = checkout(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(outside, 'deep'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'deep', 'keep.txt'), 'outside the run state');
  const dead = ENDED_PID;
  const killed = legacyRun(root, `run-${dead}-AbCdEf`, 'running');
  fs.symlinkSync(outside, path.join(killed, 'source'), linkType);
  fs.symlinkSync(outside, path.join(runsOf(root), `run-${dead}-LiNkEd`), linkType);
  const { work } = await scan(root);
  assert.deepEqual(fs.readdirSync(runsOf(root)), [path.basename(work)]);
  assert.equal(fs.readFileSync(path.join(outside, 'deep', 'keep.txt'), 'utf8'), 'outside the run state');
  assert.deepEqual(fs.readdirSync(outside), ['deep']);
});
