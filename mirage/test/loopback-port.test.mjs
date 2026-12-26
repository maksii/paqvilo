// @test-kind contract: a port released for another process stays outside the range the system assigns to other sockets.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { askWindowsRefusal, holdLoopbackPort } from '../lib/loopback-port.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const closing = (server) => () => new Promise((resolve) => server.close(resolve));

async function hold(t, options) {
  const server = await holdLoopbackPort(options);
  ownedFixture(t).add(closing(server));
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  return port;
}

test('a held port lies below the ephemeral range and skips a port in use', async (t) => {
  for (const start of [null, 32768]) {
    const used = await hold(t, { rangeStart: async () => start });
    assert.ok(used >= 20_000 && used < 32_000, String(used));
    const picks = [used, used, used + 1, used + 2, used + 3];
    const next = await hold(t, { rangeStart: async () => start, pick: () => picks.shift() ?? 20_000 });
    assert.notEqual(next, used);
  }
});

test('a container that moved its ephemeral range keeps the port the system assigns', async (t) => {
  const pick = () => assert.fail('the port must come from the published range');
  assert.ok((await hold(t, { rangeStart: async () => 8800, pick })) > 0);
});

test('a refused address is reported and an exhausted range names itself', async (t) => {
  await assert.rejects(holdLoopbackPort({ rangeStart: async () => null, pick: () => 70_000 }), {
    code: 'ERR_SOCKET_BAD_PORT',
  });
  const used = await hold(t, { rangeStart: async () => null });
  await assert.rejects(
    holdLoopbackPort({ rangeStart: async () => null, pick: () => used }),
    /No free loopback port found in 20000-31999/,
  );
});

const BOTH_CAUSES =
  /^Windows refuses port \d+ \(EACCES\): another program holds it exclusively .*, or .*netsh int ipv4 show/;

test('only a listen that Windows refuses with EACCES names an exclusive use and a reserved range', async () => {
  const asked = (platform, code) => askWindowsRefusal(50_450, { platform, codeOf: async () => code });
  assert.match(await asked('win32', 'EACCES'), BOTH_CAUSES);
  assert.equal(await asked('win32', 'EADDRINUSE'), '');
  assert.equal(await asked('win32', null), '', 'the port was released meanwhile');
  assert.equal(await asked('linux', 'EACCES'), '');
});

test(
  'a port that a program holds exclusively is not only called reserved',
  { skip: process.platform !== 'win32' && 'only Windows refuses such a port with EACCES' },
  async (t) => {
    const script =
      '$held = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Any, 0); $held.ExclusiveAddressUse = $true; ' +
      '$held.Start(); [Console]::Out.WriteLine($held.LocalEndpoint.Port); [void][Console]::In.ReadLine()';
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    });
    const ended = once(holder, 'exit');
    ownedFixture(t).add(async () => {
      holder.stdin.end();
      await ended;
    });
    const [port] = await once(holder.stdout.setEncoding('utf8'), 'data');
    assert.match(await askWindowsRefusal(Number(port)), BOTH_CAUSES);
  },
);
