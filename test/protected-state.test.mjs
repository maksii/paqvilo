// @test-kind security: Protected credentials must remain encrypted, purpose-bound, and safe against failed writes.
import { makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { saveProtectedState, loadProtectedState } from '../lense/dataverse/index.mjs';
import { protectSecret } from '../lense/dataverse/connection.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { temporaryKeychain } from './helpers/temporary-keychain.mjs';
test('protected JSON validates private location, bounded purpose and JSON without revealing values', async (t) => {
  // A private directory: a regressed validation would otherwise write into the shared temporary folder.
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'protected-json-invalid-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await assert.rejects(
    saveProtectedState(path.join(dir, 'outside.json'), { password: 'sample' }, { purpose: 'fixture' }),
    /ignored/,
  );
  const file = path.join(dir, '.paqvilo', 'fixture.json');
  await assert.rejects(saveProtectedState(file, { password: 'sample' }, { purpose: 'space invalid' }), /purpose/);
  await assert.rejects(saveProtectedState(file, { value: undefined }, { purpose: 'fixture' }), /plain acyclic JSON/);
  await assert.rejects(saveProtectedState(file, { value: Infinity }, { purpose: 'fixture' }), /plain acyclic JSON/);
  await assert.rejects(saveProtectedState(file, { value: 'x'.repeat(300000) }, { purpose: 'fixture' }), /size bound/);
  await assert.rejects(fs.access(path.dirname(file)), { code: 'ENOENT' });
});
// Hang guard only: it drives a runtime, the CLI or child processes through this file's fixtures; on a loaded slow host that is slow, not hung.
test(
  'protected state has encrypted durable roundtrip, purpose binding and exclusive writes or explicit platform refusal',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'protected-json-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, '.paqvilo', 'identity.json'),
      value = {
        contacts: [
          {
            id: 'fixture',
            password: 'InventedCredentialMustNotAppearInFile',
            unicode: 'Україна 漢字 🔐',
            multiline: 'line one\nline two',
          },
        ],
      },
      purpose = 'native-test-identity';
    if (!['win32', 'darwin'].includes(process.platform)) {
      await assert.rejects(saveProtectedState(file, value, { purpose }), /Windows DPAPI/);
      await assert.rejects(fs.access(file), { code: 'ENOENT' });
      return;
    }
    temporaryKeychain(t);
    const store = process.platform === 'darwin' ? 'macOS Keychain' : 'Windows DPAPI CurrentUser';
    const metadata = await saveProtectedState(file, value, { purpose });
    assert.equal(metadata.protection, store);
    assert.equal(Object.hasOwn(metadata, 'protectedValue'), false);
    const bytes = await fs.readFile(file, 'utf8');
    assert.doesNotMatch(bytes, /InventedCredential|contacts|password/);
    assert.deepEqual(await loadProtectedState(file, { purpose }), value);
    await assert.rejects(saveProtectedState(file, { replacement: true }, { purpose }), { code: 'EEXIST' });
    assert.equal(await fs.readFile(file, 'utf8'), bytes);
    await assert.rejects(loadProtectedState(file, { purpose: 'wrong-purpose' }), /purpose/);
    const envelope = JSON.parse(bytes);
    envelope.purpose = 'wrong-purpose';
    await fs.writeFile(file, JSON.stringify(envelope));
    await assert.rejects(loadProtectedState(file, { purpose: 'wrong-purpose' }), /inner purpose/);
    await saveProtectedState(file, { replacement: true }, { purpose, exclusive: false });
    assert.deepEqual(await loadProtectedState(file, { purpose }), { replacement: true });
    const encrypted = await protectSecret('Invented malformed ciphertext fixture');
    const damaged = Buffer.from(encrypted, 'base64');
    damaged[damaged.length - 1] ^= 1;
    for (const ciphertext of [
      'not-base64',
      Buffer.from('not a DPAPI envelope').toString('base64'),
      damaged.toString('base64'),
    ])
      await assert.rejects(protectSecret(ciphertext, true), {
        message: `${process.platform === 'darwin' ? 'macOS Keychain' : 'Windows'} credential encryption/decryption failed; no plaintext fallback.`,
      });
  },
);

// @test-kind security: the Keychain key stays out of process arguments, two first uses agree on one key, and another key opens nothing
test(
  'the macOS Keychain key is created once, never as an argument, and its loss leaves credentials unreadable',
  { skip: process.platform !== 'darwin' && 'the Keychain is part of macOS' },
  async (t) => {
    temporaryKeychain(t);
    const commands = [];
    const spawn = childProcess.spawn;
    const mock = t.mock.method(childProcess, 'spawn', (executable, args, options) => {
      commands.push([executable, ...args].join(' '));
      return spawn(executable, args, options);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });
    const protectedValues = await Promise.all(['first', 'second'].map((value) => protectSecret(value)));
    assert.deepEqual(await Promise.all(protectedValues.map((value) => protectSecret(value, true))), [
      'first',
      'second',
    ]);
    assert.ok(
      commands.every((line) =>
        /^\/usr\/bin\/security (-i|find-generic-password -s Paqvilo -a credentials -w)$/.test(line),
      ),
    );
    childProcess.execFileSync('/usr/bin/security', ['delete-generic-password', '-s', 'Paqvilo', '-a', 'credentials'], {
      stdio: 'ignore',
    });
    const lost = { message: 'macOS Keychain credential encryption/decryption failed; no plaintext fallback.' };
    await assert.rejects(protectSecret(protectedValues[0], true), lost);
    await protectSecret('a new key');
    await assert.rejects(protectSecret(protectedValues[0], true), lost);
  },
);

// @test-kind security: A failed replacement must retain the original encrypted state and remove its temporary file.
test('protected state retains ciphertext when Windows refuses replacement of a read-only destination', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows read-only destination semantics');
    return;
  }
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'protected-json-readonly-'));
  const file = path.join(dir, '.paqvilo', 'identity.json');
  t.after(async () => {
    await fs.chmod(file, 0o600).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await fs.rm(dir, { recursive: true, force: true });
  });
  const purpose = 'readonly-fixture';
  await saveProtectedState(file, { original: true }, { purpose });
  const original = await fs.readFile(file);
  await fs.chmod(file, 0o400);
  await assert.rejects(saveProtectedState(file, { replacement: true }, { purpose, exclusive: false }), {
    code: 'EPERM',
  });
  assert.deepEqual(await fs.readFile(file), original);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['identity.json']);
  await fs.chmod(file, 0o600);
  assert.deepEqual(await loadProtectedState(file, { purpose }), { original: true });
});

test('DPAPI tolerates cold startup past 15 seconds, remains bounded, and withholds failed output', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const children = [];
  const mock = t.mock.method(childProcess, 'spawn', (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.input = '';
    child.stdin = new Writable({
      write(chunk, encoding, done) {
        child.input += chunk.toString();
        done();
      },
    });
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      queueMicrotask(() => child.emit('close', null));
      return true;
    };
    assert.equal(executable, 'powershell.exe');
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.ok(!args.join(' ').includes('Invented private input'));
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delayed = protectSecret('Invented private input');
  t.mock.timers.tick(15_001);
  assert.equal(children[0].killed, false, 'Cold process is still allowed to finish');
  assert.equal(children[0].input, 'Invented private input');
  children[0].stdout.write('AQID');
  children[0].emit('close', 0);
  assert.equal(await delayed, 'AQID');
  const timeout = assert.rejects(protectSecret('Invented private input'), {
    message: 'Windows credential encryption/decryption failed; no plaintext fallback.',
  });
  t.mock.timers.tick(60_000);
  await timeout;
  assert.equal(children[1].killed, true);
  for (const [code, stdout, stderr] of [
    [1, 'Invented secret output', 'Invented error detail'],
    [0, '', ''],
    [0, 'Invented invalid ciphertext', ''],
    [0, 'AQID', 'Invented error detail'],
  ]) {
    const failed = assert.rejects(protectSecret('Invented private input'), {
      message: 'Windows credential encryption/decryption failed; no plaintext fallback.',
    });
    const child = children.at(-1);
    child.stdout.write(stdout);
    child.stderr.write(stderr);
    child.emit('close', code);
    await failed;
  }
});
