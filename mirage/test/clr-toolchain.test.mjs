// @test-kind contract: the plug-in host toolchain is the .NET Framework on Windows and a .NET 10+ SDK on macOS and Linux
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  clrHostCommand,
  clrHostEnvironment,
  clrToolchain,
  clrHostFileName,
  clrRuntime,
  DOTNET_MIN_MAJOR,
  dotnetToolchain,
  removeClrHostLeftovers,
} from '../lib/clr-toolchain.mjs';
import { findDotnetSdk } from '../lib/dotnet-build-api.mjs';

test('an ended .NET host loses exactly its own debugger pipes and diagnostics socket', (t) => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paq-clr-leftovers-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  // The socket's name is cut where its path reaches the length of a Unix socket address: every cut that still ends
  // the process id is this host's.
  const own = [
    'clr-debug-pipe-712-689-in',
    'clr-debug-pipe-712-689-out',
    'dotnet-diagnostic-712-689-socket',
    'dotnet-diagnostic-712-690-sock',
    'dotnet-diagnostic-712-691-',
    'dotnet-diagnostic-712-692',
    'dotnet-diagnostic-712-6',
    'dotnet-diagnostic-712-',
  ];
  // Hosts whose process id only shares digits with this one, a name cut inside the process id (other processes have
  // the same one), and files that merely look alike.
  const others = [
    'clr-debug-pipe-7123-689-in',
    'clr-debug-pipe-1712-689-out',
    'clr-debug-pipe-712-689-',
    'dotnet-diagnostic-71-2689-socket',
    'dotnet-diagnostic-7123-689-sock',
    'dotnet-diagnostic-712',
    'dotnet-diagnostic-71',
    'dotnet-diagnostic-',
    'dotnet-diagnostic-712-689-socket.txt',
    'dotnet-diagnostic-712-689-sockets',
    'dotnet-diagnostic-712--socket',
    'dotnet-diagnostic-712-notes',
    'clr-debug-pipe-712-689-in.txt',
    'clr-debug-pipe-712-notes-in',
    'notes-712.txt',
  ];
  for (const name of [...own, ...others]) fs.writeFileSync(path.join(folder, name), '');
  removeClrHostLeftovers(null, 712, { TMPDIR: folder }, 'linux');
  removeClrHostLeftovers('/usr/bin/dotnet', undefined, { TMPDIR: folder }, 'linux');
  assert.deepEqual(fs.readdirSync(folder).sort(), [...own, ...others].sort(), 'no .NET host, or none started');
  removeClrHostLeftovers('dotnet.exe', 712, { TMPDIR: folder }, 'win32');
  assert.deepEqual(fs.readdirSync(folder).sort(), [...own, ...others].sort(), 'Windows uses no Unix socket files');
  removeClrHostLeftovers('/usr/bin/dotnet', 712, { TMPDIR: folder }, 'linux');
  assert.deepEqual(fs.readdirSync(folder).sort(), [...others].sort());
  assert.doesNotThrow(() =>
    removeClrHostLeftovers('/usr/bin/dotnet', 712, { TMPDIR: path.join(folder, 'absent') }, 'linux'),
  );
});

test('Windows compiles with the .NET Framework 4 compiler and runs the host executable itself', () => {
  const toolchain = clrToolchain({ platform: 'win32', env: { WINDIR: 'D:\\Windows' } });
  assert.equal(toolchain.kind, 'netfx');
  assert.equal(toolchain.compiler, path.join('D:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'));
  assert.equal(toolchain.launcher, null);
  assert.deepEqual(clrHostCommand(null, 'host.exe', ['--parent', '7']), ['host.exe', ['--parent', '7']]);
  const env = { PATH: '/bin', TZ: 'Europe/Kyiv', NO_PROXY: 'localhost' };
  const shell = {
    HTTP_PROXY: 'http://127.0.0.1:8',
    https_proxy: 'http://127.0.0.1:8',
    All_Proxy: 'http://127.0.0.1:8',
  };
  assert.deepEqual(
    clrHostEnvironment(null, { ...env, ...shell }),
    env,
    'the .NET Framework host pins UTC itself and gets no proxy',
  );
});

// @test-kind contract+security: a Windows worker must verify the short path and keep the cache location out of errors
test(
  'the Windows .NET host accepts only a verified short path for a semicolon directory',
  {
    skip: process.platform !== 'win32' && 'Windows short paths',
  },
  (t) => {
    const directory = 'C:\\Private\\Test;Plan';
    const short = 'C:\\PRIVATE\\TESTPL~1';
    const command = () => clrHostCommand('dotnet.exe', path.join(directory, 'host.exe'), []);
    // Windows workers get an ordinary case-sensitive environment object.
    t.mock.property(process, 'env', { SYSTEMROOT: 'C:\\Windows' });
    const spawn = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: short }));
    syncBuiltinESMExports();
    t.after(() => {
      spawn.mock.restore();
      syncBuiltinESMExports();
    });
    const resolve = t.mock.method(fs.realpathSync, 'native', () => directory);
    assert.deepEqual(command(), ['dotnet.exe', [path.join(short, 'host.exe')]]);
    assert.ok(path.isAbsolute(spawn.mock.calls[0].arguments[0]));
    resolve.mock.mockImplementation(() => 'C:\\Private\\Another');
    assert.throws(command, /cache path without a semicolon/);
    resolve.mock.mockImplementation(() => {
      throw Object.assign(new Error(short), { code: 'EACCES' });
    });
    assert.throws(command, (error) => {
      assert.match(error.message, /cache path without a semicolon/);
      assert.ok(!error.message.includes(short));
      return true;
    });
  },
);

/** A dotnet root with an executable dotnet and SDK folders holding the C# compiler, as the installers lay it out. */
function dotnetRoot(t, versions) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paq-clr-toolchain-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'dotnet'), '#!/bin/sh\n', { mode: 0o755 });
  for (const version of versions) {
    const roslyn = path.join(root, 'sdk', version, 'Roslyn', 'bincore');
    fs.mkdirSync(roslyn, { recursive: true });
    fs.writeFileSync(path.join(roslyn, 'csc.dll'), '');
  }
  return root;
}

test(
  'macOS and Linux use the newest .NET SDK of the supported major versions, found through a PATH link',
  { skip: process.platform === 'win32' && 'POSIX executable modes' },
  (t) => {
    const root = dotnetRoot(t, ['9.0.300', '10.0.100-rc.2.25502.107', '10.0.100', '11.0.100-preview.1', '10.0.204']);
    // A distribution package links /usr/bin/dotnet (here a PATH folder) into its root.
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(path.join(root, 'dotnet'), path.join(bin, 'dotnet'));
    for (const platform of ['darwin', 'linux']) {
      const toolchain = clrToolchain({ platform, env: { PATH: ['relative/bin', bin].join(':') }, folders: [] });
      assert.equal(toolchain.kind, 'dotnet', platform);
      assert.equal(toolchain.dotnet, path.join(root, 'dotnet'), 'the link is followed to its root');
      // Releases sort above their own previews and older releases: 11.0.100-preview.1 is newer than 10.0.204.
      assert.equal(toolchain.sdkVersion, '11.0.100-preview.1');
      assert.equal(toolchain.launcher, toolchain.dotnet);
    }
    const env = clrHostEnvironment('/usr/bin/dotnet', {
      PATH: '/bin',
      TZ: 'Europe/Kyiv',
      DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1',
    });
    assert.equal(env.TZ, 'UTC', 'the .NET host runs in the sandbox UTC zone');
    assert.equal(env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT, '0', 'the .NET host formats with cultures');
    assert.equal(env.PATH, '/bin');
    assert.deepEqual(clrHostCommand('/usr/bin/dotnet', '/cache/host.exe', ['--parent', '7']), [
      '/usr/bin/dotnet',
      ['/cache/host.exe', '--parent', '7'],
    ]);
  },
);

test(
  'DOTNET_ROOT and the standard install folders are searched, and an SDK older than the supported one is not used',
  { skip: process.platform === 'win32' && 'POSIX executable modes' },
  (t) => {
    const current = dotnetRoot(t, [`${DOTNET_MIN_MAJOR}.0.100`]);
    const old = dotnetRoot(t, [`${DOTNET_MIN_MAJOR - 1}.0.300`]);
    assert.equal(
      clrToolchain({ platform: 'linux', env: { DOTNET_ROOT: current }, folders: [] }).dotnet,
      path.join(current, 'dotnet'),
    );
    assert.equal(
      clrToolchain({ platform: 'linux', env: {}, folders: [current] }).sdkVersion,
      `${DOTNET_MIN_MAJOR}.0.100`,
    );
    // Only an older SDK: none, so Mirage reports the CLR host as unavailable and suggests mocks.
    assert.equal(clrToolchain({ platform: 'darwin', env: { DOTNET_ROOT: old }, folders: [old] }), null);
    // A root whose SDK lacks the compiler (a runtime-only install with a stray folder) is not used either.
    fs.rmSync(path.join(current, 'sdk', `${DOTNET_MIN_MAJOR}.0.100`, 'Roslyn'), { recursive: true });
    assert.equal(clrToolchain({ platform: 'linux', env: {}, folders: [current] }), null);
  },
);

test(
  'findDotnetSdk answers with the SDK that the builds use, or with what to do without one',
  { skip: process.platform === 'win32' && 'POSIX executable modes' },
  async (t) => {
    const version = `${DOTNET_MIN_MAJOR}.0.100`;
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paq-clr-toolchain-home-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.renameSync(dotnetRoot(t, [version]), path.join(home, '.dotnet'));
    // A start from an editor or a service has a short PATH; the SDK is in a standard folder.
    const env = { HOME: home, PATH: '/usr/bin:/bin' };
    const found = await findDotnetSdk({ env });
    const used = dotnetToolchain({ env });
    assert.deepEqual(found, {
      ok: true,
      minimumMajor: DOTNET_MIN_MAJOR,
      version: used.sdkVersion,
      command: used.dotnet,
      root: used.root,
    });
    if (!fs.existsSync('/usr/bin/dotnet')) assert.equal(found.command, path.join(home, '.dotnet', 'dotnet'));
    // No installed SDK of this computer counts here.
    t.mock.method(fs, 'readdirSync', () => []);
    syncBuiltinESMExports();
    const { reason, ...missing } = await findDotnetSdk({ env });
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual(missing, { ok: false, minimumMajor: DOTNET_MIN_MAJOR, version: null, command: null, root: null });
    assert.match(reason, /No \.NET SDK 10 or later was found\. Install one, or set DOTNET_ROOT/);
    await assert.rejects(findDotnetSdk({ path: '/usr/bin' }), /path/);
    await assert.rejects(findDotnetSdk({ env: null }), /env must be an object/);
  },
);

test('a .NET SDK is also found on Windows, beside the .NET Framework host toolchain', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paq-clr-toolchain-win-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'Program Files', 'dotnet');
  fs.mkdirSync(path.join(installed, 'sdk', '9.0.300', 'Roslyn', 'bincore'), { recursive: true });
  fs.mkdirSync(path.join(installed, 'sdk', '11.0.100', 'Roslyn', 'bincore'), { recursive: true });
  for (const version of ['9.0.300', '11.0.100'])
    fs.writeFileSync(path.join(installed, 'sdk', version, 'Roslyn', 'bincore', 'csc.dll'), '');
  // An installation without dotnet.exe is not a toolchain; the installer's folder is searched by default.
  const env = { ProgramFiles: path.join(root, 'Program Files'), PATH: '' };
  assert.equal(dotnetToolchain({ platform: 'win32', env }), null);
  const select = (value) => clrToolchain({ platform: 'win32', env: { ...env, PAQVILO_CLR_RUNTIME: value } });
  assert.equal(select('dotnet'), null, 'a missing SDK does not fall back to .NET Framework');
  assert.throws(() => select('invalid'), /PAQVILO_CLR_RUNTIME/);
  fs.writeFileSync(path.join(installed, 'dotnet.exe'), '', { mode: 0o755 });
  const found = dotnetToolchain({ platform: 'win32', env });
  assert.deepEqual(select('dotnet'), found);
  assert.equal(select('netfx').launcher, null);
  assert.equal(found.kind, 'dotnet');
  assert.equal(found.dotnet, path.join(installed, 'dotnet.exe'));
  assert.equal(found.sdkVersion, '11.0.100', 'the newest SDK of a supported major version');
  // PATH entries are separated by semicolons on Windows.
  assert.equal(
    dotnetToolchain({ platform: 'win32', env: { PATH: ['C:\\absent', installed].join(';') }, folders: [] }).dotnet,
    path.join(installed, 'dotnet.exe'),
  );
  assert.equal(
    clrToolchain({ platform: 'win32', env }).kind,
    'netfx',
    'the Windows plug-in host keeps the .NET Framework',
  );
});

// @test-kind contract: with dotnet selected on Windows the host is a .dll that dotnet.exe loads, not a program of its own.
test('the Windows dotnet host is a .dll and the .NET Framework host an .exe', () => {
  const kindOf = (env) => clrRuntime({ platform: 'win32', env });
  const host = clrHostFileName(kindOf({ PAQVILO_CLR_RUNTIME: 'dotnet' }));
  assert.equal(host, 'paqvilo-plugin-host.dll');
  assert.deepEqual(clrHostCommand('dotnet.exe', host, ['--parent', '7']), ['dotnet.exe', [host, '--parent', '7']]);
  assert.equal(clrHostFileName(kindOf({})), 'paqvilo-plugin-host.exe');
});

// @test-kind contract: Windows companion services find user installations after DOTNET_ROOT, PATH and Program Files.
test('Windows finds a user SDK outside PATH and preserves the priority of explicit and machine installs', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paq-clr-user-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = (...folders) => {
    const directory = path.join(root, ...folders);
    const roslyn = path.join(directory, 'sdk', `${DOTNET_MIN_MAJOR}.0.100`, 'Roslyn', 'bincore');
    fs.mkdirSync(roslyn, { recursive: true });
    fs.writeFileSync(path.join(roslyn, 'csc.dll'), '');
    fs.writeFileSync(path.join(directory, 'dotnet.exe'), '', { mode: 0o755 });
    return directory;
  };
  const find = (env) => dotnetToolchain({ platform: 'win32', env: { ProgramFiles: root, ...env } })?.root;
  const profile = install('.dotnet');
  assert.equal(find({ USERPROFILE: root }), profile);
  const local = install('Microsoft', 'dotnet');
  assert.equal(find({ LOCALAPPDATA: root }), local);
  const env = { USERPROFILE: root, LOCALAPPDATA: root };
  const machine = install('dotnet');
  assert.equal(find(env), machine);
  const PATH = install('on-path');
  assert.equal(find({ ...env, PATH }), PATH);
  const explicit = install('explicit');
  assert.equal(find({ ...env, PATH, DOTNET_ROOT: explicit }), explicit);
});
