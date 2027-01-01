// @test-kind contract: the Windows process identity is the start time Get-Process reports for the process, digit for digit, and a process that is gone or cannot be opened has none; lock and ownership files hold that value
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { processIdentity, processIdentityAsync } from '../lense/process-identity.mjs';

// What the identity has been since the first record was written: the script earlier versions ran.
const recordedForm = (pid) =>
  `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().Ticks`;
function recorded(pid) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', recordedForm(pid)], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.error, undefined);
  return result.status === 0 ? result.stdout.trim() || null : null;
}

test(
  'a Windows identity read answers what the Get-Process form answers for a live, an ended and a system process',
  { skip: process.platform === 'win32' ? false : 'the PowerShell read is the Windows one' },
  async (t) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    t.after(() => child.kill());
    await once(child, 'spawn');
    const live = recorded(child.pid);
    assert.match(live, /^\d{18}$/);
    assert.equal(processIdentity(child.pid), live);
    assert.equal(await processIdentityAsync(child.pid), live);
    assert.equal(processIdentity(process.pid), recorded(process.pid));

    child.kill();
    await once(child, 'exit');
    // Windows may give the PID to another process at once: the ended one's start time is gone either way.
    assert.notEqual(recorded(child.pid), live);
    assert.notEqual(processIdentity(child.pid), live);
    assert.notEqual(await processIdentityAsync(child.pid), live);
    // No Windows process has this PID (they are multiples of four).
    assert.equal(recorded(999_999_999), null);
    assert.equal(processIdentity(999_999_999), null);
    assert.equal(await processIdentityAsync(999_999_999), null);

    // System cannot be opened by a user: it reads nothing either way (and the same start time for an administrator).
    const system = recorded(4);
    assert.equal(processIdentity(4), system);
    assert.equal(await processIdentityAsync(4), system);
  },
);
