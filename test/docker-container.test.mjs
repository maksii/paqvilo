// @test-kind contract: the Docker image's entrypoint and loopback relay, designed so published ports reach loopback-only runtimes unchanged
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { assertListenerClosed } from '../mirage/test/support/closed-listener.mjs';
import {
  containerAddresses,
  hostNetwork,
  loopbackListenerPorts,
  portFilter,
  startLoopbackRelay,
} from '../docker/loopback-relay.mjs';
import {
  containerCommand,
  linkToolkit,
  plan,
  servesRuntimes,
  shadowedToolkit,
  stopArguments,
} from '../docker/entrypoint.mjs';
import { answers, health, socketOwners } from '../docker/healthcheck.mjs';
import { isForeignHost } from '../lense/process-identity.mjs';
import { branchSlug, imageTags, VARIANTS } from '../scripts/docker-image.mjs';
import { tempDirSync } from './fixture.mjs';

// An invented /proc/net/tcp table: header, then local address, remote address and state columns.
const procTable = (...rows) =>
  [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    ...rows.map(
      ([local, state, remote = '00000000:0000'], index) =>
        `   ${index}: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${1000 + index} 1`,
    ),
  ].join('\n');

test('only 127.0.0.1 listeners are relay candidates', () => {
  const table = procTable(
    ['0100007F:2253', '0A'], // 127.0.0.1:8787 listening
    ['0100007F:2273', '0A'], // 127.0.0.1:8819 listening
    ['00000000:0016', '0A'], // 0.0.0.0:22 already reachable on the container address
    ['0B00007F:A0F1', '0A'], // 127.0.0.11, Docker's embedded DNS
    ['0200A8C0:2253', '0A'], // 192.168.0.2:8787
    ['0100007F:C350', '01', '0100007F:2253'], // an established connection
    ['0100007F:0000', '0A'],
  );
  assert.deepEqual([...loopbackListenerPorts(table)], [8787, 8819]);
  assert.deepEqual([...loopbackListenerPorts('')], []);
});

test('port filters accept listed ports and ranges and refuse malformed ones', () => {
  const accept = portFilter('8787-8790, 8800-8899,9000');
  assert.deepEqual([8786, 8787, 8790, 8791, 8800, 8899, 8900, 9000].map(accept), [
    false,
    true,
    true,
    false,
    true,
    true,
    false,
    true,
  ]);
  assert.equal(portFilter('')(1), true);
  assert.equal(portFilter(undefined)(65535), true);
  for (const bad of ['8790-8787', '0', '70000', 'http', '8787-', '8787,,8788'])
    assert.throws(() => portFilter(bad), /Invalid port filter/, bad);
});

test('container addresses are the non-internal IPv4 ones', () => {
  assert.deepEqual(
    containerAddresses({
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth0: [
        { address: '172.18.0.2', family: 'IPv4', internal: false },
        { address: 'fe80::1', family: 'IPv6', internal: false },
      ],
      eth1: [{ address: '10.0.0.4', family: 4, internal: false }],
    }),
    ['172.18.0.2', '10.0.0.4'],
  );
});

function request(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/probe', headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

// Ending a mirror may reset its open connections rather than end them; either way they close.
const closed = (socket) =>
  new Promise((resolve) => {
    socket.on('error', () => {});
    socket.on('close', resolve);
  });

/**
 * Follows the scans of a relay through the table a test gives it. The relay scans one at a time and reads the table
 * once, at the start of each scan: a read tells that every scan before it is complete. Nothing here measures time; a
 * relay that never reaches the awaited state is ended by the limit of the test run.
 */
function scanned(readTable) {
  let reads = 0;
  const waiting = [];
  const next = () => new Promise((resolve) => waiting.push(resolve));
  return {
    readTable: async () => {
      reads++;
      for (const resolve of waiting.splice(0)) resolve();
      return readTable();
    },
    /** How many scans the relay has started. */
    reads: () => reads,
    /** Settles once `condition()` holds; it is looked at now and whenever the relay starts a scan. */
    async until(condition) {
      while (!condition()) await next();
    },
  };
}

test('the relay mirrors a listener while it is listed, keeps the Host header and closes with open connections', async (t) => {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`${req.headers.host} ${req.url}`);
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  t.after(() => target.close());
  const port = target.address().port;
  let listed = true;
  const table = scanned(async () =>
    procTable(...(listed ? [[`0100007F:${port.toString(16).toUpperCase()}`, '0A']] : [])),
  );
  const relay = startLoopbackRelay({
    readTable: table.readTable,
    // The mirror takes another port of the same loopback here; in a container it is the same port on eth0.
    bindHosts: ['127.0.0.1'],
    owners: async () => new Map([['1000', '42']]),
    bindPort: () => 0,
    intervalMs: 10,
  });
  t.after(() => relay.close());
  await relay.started;
  assert.deepEqual([...relay.ports()], [port]);
  const mirror = relay.address(port).port;
  assert.notEqual(mirror, port);
  // The relay forwards bytes unchanged: the runtime sees the Host header the browser sent.
  assert.deepEqual(await request(mirror, { host: `127.0.0.1:${port}` }), {
    status: 200,
    body: `127.0.0.1:${port} /probe`,
  });

  const idle = net.connect(mirror, '127.0.0.1');
  await once(idle, 'connect');
  const idleClosed = closed(idle);
  listed = false;
  await table.until(() => relay.ports().size === 0); // the mirror stops
  await idleClosed;
  // The freed mirror port may already belong to another listener of the machine: no answer there is the runtime's.
  await assertListenerClosed(`http://127.0.0.1:${mirror}`, async () => {
    const answer = await request(mirror, { host: `127.0.0.1:${port}` }).catch(() => null);
    return answer?.body === `127.0.0.1:${port} /probe`;
  });

  listed = true;
  await table.until(() => relay.ports().size === 1); // the mirror returns
  const kept = net.connect(relay.address(port).port, '127.0.0.1');
  await once(kept, 'connect');
  const keptClosed = closed(kept);
  await relay.close();
  await keptClosed;
  assert.equal(relay.ports().size, 0);
});

test('the relay delivers everything a listener sends before it closes the connection', async (t) => {
  const reply = Buffer.alloc(2 * 1024 * 1024, 'x');
  const target = net.createServer((socket) => socket.end(reply));
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  t.after(() => target.close());
  const port = target.address().port;
  const relay = startLoopbackRelay({
    readTable: async () => procTable([`0100007F:${port.toString(16)}`, '0A']),
    bindHosts: ['127.0.0.1'],
    owners: async () => new Map([['1000', '42']]),
    bindPort: () => 0,
    intervalMs: 10,
  });
  t.after(() => relay.close());
  await relay.started;
  const client = net.connect(relay.address(port).port, '127.0.0.1');
  let received = 0;
  client.on('data', (chunk) => (received += chunk.length));
  client.on('error', () => {});
  await new Promise((resolve) => client.on('close', resolve));
  assert.equal(received, reply.length);
});

test('the relay skips a port its bind address cannot take and keeps scanning', async (t) => {
  const busy = net.createServer().listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  const messages = [];
  const port = busy.address().port;
  const table = scanned(async () => procTable([`0100007F:${port.toString(16)}`, '0A']));
  const relay = startLoopbackRelay({
    readTable: table.readTable,
    bindHosts: ['127.0.0.1'],
    owners: async () => new Map([['1000', '42']]),
    bindPort: () => port,
    intervalMs: 10,
    log: (message) => messages.push(message),
  });
  t.after(() => relay.close());
  await relay.started;
  await table.until(() => table.reads() > 3); // more scans
  assert.equal(relay.ports().size, 0);
  assert.deepEqual(messages, [`not relaying 127.0.0.1:${port}: EADDRINUSE`]);
});

// @test-kind security: with --network host the container shares the host's loopback; a host service must never be published on its network addresses.
test('the relay publishes only listeners of processes inside the container', async (t) => {
  const servers = [];
  for (let index = 0; index < 2; index++) {
    const server = net.createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    servers.push(server.address().port);
  }
  const [own, host] = servers;
  const messages = [];
  let asked = 0;
  // procTable numbers the inodes 1000, 1001, ... in row order.
  const table = scanned(async () =>
    procTable([`0100007F:${own.toString(16)}`, '0A'], [`0100007F:${host.toString(16)}`, '0A']),
  );
  const relay = startLoopbackRelay({
    readTable: table.readTable,
    owners: async () => {
      asked++;
      return new Map([['1000', '42']]);
    },
    bindHosts: ['127.0.0.1'],
    bindPort: () => 0,
    intervalMs: 10,
    log: (message) => messages.push(message),
  });
  t.after(() => relay.close());
  await relay.started;
  await table.until(() => asked >= 1); // the owners
  const scans = asked;
  // Three further scans have started, so two further ones are complete.
  const seen = table.reads();
  await table.until(() => table.reads() >= seen + 3);
  assert.deepEqual([...relay.ports()], [own]);
  assert.deepEqual(messages, [
    `not relaying port ${host}: it belongs to a process outside this container`,
    `relaying port ${own}`,
  ]);
  assert.equal(asked, scans, 'known listeners are not looked up again');
});

// @test-kind security: with --network host a relay would publish Mirage, which answers loopback only, on the machine's network addresses.
test('the machine network is told from a container network', () => {
  const at = (files, interfaces) =>
    hostNetwork({ exists: (file) => files.includes(file), interfaces: () => interfaces });
  // Linux has this setting only in its first network namespace.
  assert.equal(at(['/proc/sys/net/core/netdev_max_backlog'], ['lo']), true);
  // Docker Desktop's engine runs in another namespace, which has the engine's bridges.
  assert.equal(at(['/sys/class/net/docker0/bridge'], ['docker0', 'eth0', 'lo']), true);
  assert.equal(at([], ['eth0', 'lo']), false);
  const unreadable = () => {
    throw new Error('no /sys');
  };
  assert.equal(hostNetwork({ exists: () => false, interfaces: unreadable }), false);
});

test('listeners are known without a relay address or an accepted port, and closing reports the ones left', async () => {
  let rows = [['0100007F:2253', '0A']];
  const relay = startLoopbackRelay({
    readTable: async () => procTable(...rows),
    bindHosts: [],
    owners: async () => new Map([['1000', '42']]),
    accept: () => false,
    intervalMs: 10,
  });
  await relay.started;
  assert.equal(relay.ports().size, 0);
  assert.deepEqual([...relay.listening()], [8787], 'a supervised runtime counts although nothing relays it');
  assert.deepEqual(await relay.close(), [8787]);
  rows = [];
  const ended = startLoopbackRelay({ readTable: async () => procTable(...rows), bindHosts: [], intervalMs: 10 });
  await ended.started;
  assert.deepEqual(await ended.close(), []);
});

// @test-kind contract: a killed container's records are stale only once the kernel shows that its lease is free.
test('another container has ended exactly when its lease file exists and nobody holds it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-leases-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const leasesFile = path.join(root, 'leases');
  const leases = path.join(root, 'containers');
  fs.mkdirSync(leases);
  fs.writeFileSync(path.join(leases, 'a0f63feffea3.lock'), '');
  let free = true;
  const ended = (host, options) =>
    !isForeignHost(host, 'linux/this-container', { platform: 'linux', leasesFile, free: () => free, ...options });
  assert.equal(ended('linux/a0f63feffea3'), false, 'outside the image nothing is known');
  fs.writeFileSync(leasesFile, `${leases}\n`);
  assert.equal(ended('linux/a0f63feffea3'), true);
  free = false;
  assert.equal(ended('linux/a0f63feffea3'), false, 'a running container holds its lease');
  free = true;
  assert.equal(ended('linux/b1f63feffea3'), false, 'no lease file: an older image, or another machine');
  assert.equal(ended('win32/a0f63feffea3'), false);
  assert.equal(ended('linux/../containers/a0f63feffea3'), false);
  assert.equal(ended('linux/a0f63feffea3', { platform: 'win32' }), false);
});

test('container arguments choose the demo, a Paqvilo command, a supervised start or a program', () => {
  for (const argv of [
    ['paqvilo', 'mirage', 'start', '--config', 'c.yml'],
    ['lense', 'mirage', 'start', '--config', 'c.yml'],
    ['paqvilo', 'lense', 'mirage', 'start', '--config', 'c.yml'],
  ]) {
    const step = plan(argv);
    assert.equal(step.kind, 'start', argv.join(' '));
    assert.deepEqual(step.args, ['mirage', 'start', '--config', 'c.yml']);
  }
  assert.deepEqual(plan(['paqvilo']), { kind: 'program', command: 'paqvilo', args: [] });
  assert.deepEqual(plan([]), { kind: 'demo', demoDir: '/workspace/demo/paqvilo-example', args: [] });
  assert.deepEqual(plan(['demo', '--port', '8790'], { demoDir: '/d' }), {
    kind: 'demo',
    demoDir: '/d',
    args: ['--port', '8790'],
  });
  assert.deepEqual(plan(['help']), { kind: 'help' });
  assert.deepEqual(plan(['mirage', 'serve', '--site', 'a']), {
    kind: 'paqvilo',
    command: 'paqvilo',
    args: ['mirage', 'serve', '--site', 'a'],
  });
  assert.equal(plan(['mirage', 'start']).kind, 'start');
  assert.equal(plan(['--version']).kind, 'paqvilo');
  assert.deepEqual(plan(['npm', 'test']), { kind: 'program', command: 'npm', args: ['test'] });
});

// @test-kind contract: the help of `mirage start` starts nothing, so its exit code is the container's.
test('the help of a start is a plain command: nothing is supervised and nothing serves', () => {
  for (const argv of [
    ['mirage', 'start', '--help'],
    ['mirage', 'start', '-h'],
    ['paqvilo', 'mirage', 'start', '--help'],
    ['lense', 'mirage', 'start', '-h'],
    ['mirage', 'start', '--config', 'c.yml', '--help'],
  ]) {
    const args = argv.slice(argv.indexOf('mirage'));
    assert.deepEqual(plan(argv), { kind: 'paqvilo', command: 'paqvilo', args }, argv.join(' '));
    assert.equal(servesRuntimes(argv), false, argv.join(' '));
  }
  assert.equal(plan(['mirage', 'start', '--site=--help']).kind, 'start', 'a value is not the option');
});

test('a supervised start is stopped with exactly its runtime selection', () => {
  assert.deepEqual(
    stopArguments([
      'mirage',
      'start',
      '--config',
      'paqvilo.config.yml',
      '--site=sample',
      '--env',
      'dev',
      '--portals',
      'all',
      '--preset',
      'busy',
      '--preset-mode',
      'bootstrap',
      '--startup-timeout',
      '600000',
      '--solution-root',
      'a',
      '--solution-root',
      'b',
      '--allow-live-writes',
      '--json',
      '--state',
    ]),
    [
      'mirage',
      'stop',
      '--config',
      'paqvilo.config.yml',
      '--site=sample',
      '--env',
      'dev',
      '--portals',
      'all',
      '--solution-root',
      'a',
      '--solution-root',
      'b',
    ],
  );
});

test('a project node_modules on the project device is reported, never written', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-container-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const toolkit = path.join(root, 'toolkit');
  fs.mkdirSync(toolkit);
  fs.writeFileSync(path.join(toolkit, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'node_modules'), { recursive: true });

  // Same device as the project: the host's own folder, which the container leaves alone.
  assert.deepEqual(linkToolkit(project, toolkit), []);
  assert.deepEqual(fs.readdirSync(path.join(project, 'node_modules')), []);
  assert.deepEqual(linkToolkit(path.join(root, 'missing'), toolkit), []);
  assert.equal(shadowedToolkit(project, toolkit), null);

  fs.mkdirSync(path.join(project, 'node_modules', 'paqvilo'));
  fs.writeFileSync(path.join(project, 'node_modules', 'paqvilo', 'package.json'), JSON.stringify({ version: '1.0.0' }));
  assert.match(shadowedToolkit(project, toolkit), /holds paqvilo 1\.0\.0; the container's toolkit is 9\.9\.9/);
  assert.equal(shadowedToolkit(project, null), null);

  // A link to the container toolkit is the toolkit itself.
  fs.rmSync(path.join(project, 'node_modules', 'paqvilo'), { recursive: true });
  fs.symlinkSync(toolkit, path.join(project, 'node_modules', 'paqvilo'), 'junction');
  assert.equal(shadowedToolkit(project, toolkit), null);
});

test('the healthcheck probes only the containers that serve runtimes', () => {
  for (const argv of [
    [],
    ['demo'],
    ['mirage', 'serve', '--site', 'a'],
    ['paqvilo', 'mirage', 'serve'],
    ['lense', 'mirage', 'dev'],
    ['mirage', 'start'],
    ['paqvilo', 'mirage', 'start'],
    ['setup'],
    ['lense', 'dev'],
  ])
    assert.equal(servesRuntimes(argv), true, argv.join(' '));
  for (const argv of [
    ['npm', 'test'],
    ['npm', 'run', 'dev'],
    ['node', 'x.mjs', 'serve'],
    ['mirage', 'preflight'],
    ['mirage', 'status', '--site', 'dev'],
    ['--version'],
    ['help'],
    null,
  ])
    assert.equal(servesRuntimes(argv), false, String(argv));
  const entry = '/opt/paqvilo-container/entrypoint.mjs';
  assert.deepEqual(containerCommand(['tini', '--', 'node', entry, 'mirage', 'start']), ['mirage', 'start']);
  assert.deepEqual(containerCommand(['tini', '--', 'node', entry]), []);
  // An overridden entrypoint started no relay: nothing to probe.
  assert.equal(containerCommand(['sh', '-c', 'sleep 1']), null);
});

test('a serving container is healthy when its listeners accept and each runtime process answers HTTP', async () => {
  // Inodes 1000-1003: two listeners of one runtime (8787 HTTP, 8800 TDS), a second runtime's 8801, Docker's DNS.
  const table = procTable(
    ['0100007F:2253', '0A'],
    ['0100007F:2260', '0A'],
    ['0100007F:2261', '0A'],
    ['0B00007F:A1B2', '0A'],
  );
  const readTable = async () => table;
  const owners = async () =>
    new Map([
      ['1000', '30'],
      ['1001', '30'],
      ['1002', '41'],
    ]);
  const verdicts = { 8787: 'http', 8800: 'accepted', 8801: 'http' };
  const probed = [];
  const probe = async (port) => (probed.push(port), verdicts[port]);
  const options = { readTable, owners, probe };
  assert.deepEqual(await health(['npm', 'test'], options), {
    healthy: true,
    message: 'no runtime to check for this command',
  });
  assert.deepEqual(probed, []);
  assert.deepEqual(await health(['demo'], { ...options, readTable: async () => procTable() }), {
    healthy: false,
    message: 'no runtime is listening yet',
  });
  // A runtime's listener for another protocol only has to accept; 127.0.0.11 is Docker's DNS, not a runtime.
  assert.deepEqual(await health(['demo'], options), {
    healthy: true,
    message: '2 runtime process(es) answering; listening on 8787, 8800, 8801',
  });
  assert.deepEqual(probed.sort(), [8787, 8800, 8801]);
  // A stalled runtime accepts connections but answers nothing.
  verdicts[8801] = 'accepted';
  assert.deepEqual(await health(['demo'], options), {
    healthy: false,
    message: 'no HTTP answer from the runtime on 8801',
  });
  verdicts[8800] = 'refused';
  assert.deepEqual(await health(['demo'], options), {
    healthy: false,
    message: 'not accepting connections on 8800',
  });
  // Without a known owner, a listener stands alone and must answer HTTP itself.
  verdicts[8800] = 'accepted';
  verdicts[8801] = 'http';
  assert.deepEqual(await health(['demo'], { ...options, owners: async () => new Map() }), {
    healthy: false,
    message: 'no HTTP answer from the runtime on 8800',
  });
  assert.equal((await health(['demo'], { ...options, accept: (port) => port !== 8800 })).healthy, true);
  // On the machine's own network, the machine's other services are not this container's.
  assert.equal((await health(['demo'], { ...options, owners: async () => new Map([['1000', '30']]) })).healthy, false);
  assert.deepEqual(
    await health(['demo'], { ...options, owners: async () => new Map([['1000', '30']]), shared: true }),
    {
      healthy: true,
      message: '1 runtime process(es) answering; listening on 8787',
    },
  );
  // Portals of a catalogue start in parallel: answering listeners are not enough until `mirage start` has returned.
  assert.deepEqual(await health(['mirage', 'start'], { ...options, ready: async () => false }), {
    healthy: false,
    message: 'mirage start is still starting the runtimes',
  });
  assert.equal((await health(['mirage', 'start'], { ...options, ready: async () => true })).healthy, true);
});

test('a probe tells an HTTP answer from a silent or another-protocol listener and from a closed port', async (t) => {
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push([request.method, request.headers.host]);
    response.writeHead(403).end();
  });
  const silent = net.createServer(() => {});
  const other = net.createServer((socket) =>
    socket.end(Buffer.from([0x04, 0x01, 0x00, 0x25, 0, 0, 1, 0, 0, 0, 0, 0, 0])),
  );
  const closed = net.createServer();
  for (const listener of [server, silent, other, closed]) {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
  }
  const unused = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  t.after(() => [server, silent, other].forEach((listener) => listener.close()));
  assert.equal(await answers(server.address().port), 'http');
  assert.deepEqual(seen, [['HEAD', 'healthcheck.invalid']]);
  assert.equal(await answers(silent.address().port, { timeout: 100 }), 'accepted');
  assert.equal(await answers(other.address().port), 'accepted');
  assert.equal(await answers(unused), 'refused');
});

// @test-kind security: the relay requires ownership evidence before publishing a container listener.
test('the relay waits for ownership evidence before publishing a listener', async (t) => {
  let owners = null;
  const table = scanned(async () => procTable(['0100007F:2253', '0A']));
  const relay = startLoopbackRelay({
    readTable: table.readTable,
    bindHosts: [],
    owners: async () => owners,
    intervalMs: 10,
  });
  t.after(() => relay.close());
  await relay.started;
  assert.equal(relay.listening().size, 0);
  owners = new Map([['1000', '42']]);
  await table.until(() => relay.listening().has(8787)); // the owner becomes known
});

test('socket owners come from the processes descriptor links', async (t) => {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-proc-'));
  t.after(() => fs.rmSync(proc, { recursive: true, force: true }));
  for (const [pid, links] of Object.entries({ 30: ['socket:[1000]', 'pipe:[7]'], 41: ['socket:[1002]'] })) {
    fs.mkdirSync(path.join(proc, pid, 'fd'), { recursive: true });
    // Descriptor links as files: Windows refuses symbolic links to an account without that privilege.
    links.forEach((target, index) => fs.writeFileSync(path.join(proc, pid, 'fd', String(index)), target));
  }
  fs.mkdirSync(path.join(proc, 'self'));
  fs.mkdirSync(path.join(proc, '52')); // a process whose descriptors cannot be read
  assert.deepEqual(
    await socketOwners(proc, { readlink: (file) => fs.promises.readFile(file, 'utf8') }),
    new Map([
      ['1000', '30'],
      ['1002', '41'],
    ]),
  );
});

test('published tags follow the npm dist-tag for releases and the branch and commit otherwise', () => {
  const sha = 'a'.repeat(40);
  assert.deepEqual(imageTags({ version: '0.9.9', distTag: 'latest' }), ['0.9.9', '0.9', 'latest']);
  assert.deepEqual(imageTags({ variant: 'slim', version: '0.9.9', distTag: 'latest' }), [
    '0.9.9-slim',
    '0.9-slim',
    'slim',
  ]);
  assert.deepEqual(imageTags({ variant: 'msedge', version: '1.0.0-rc.1', distTag: 'next' }), [
    '1.0.0-rc.1-msedge',
    'next-msedge',
  ]);
  const preview = '0.9.9-preview.feature-x-1a2b3c4d.1764000000000.gaaaaaaaaaaaa';
  assert.deepEqual(imageTags({ version: preview, distTag: 'preview-feature-x-1a2b3c4d' }), [
    preview,
    'preview-feature-x-1a2b3c4d',
  ]);
  assert.deepEqual(imageTags({ branch: 'Feature/Docker Support', sha }), [
    'branch-feature-docker-support',
    `sha-${'a'.repeat(12)}`,
  ]);
  assert.deepEqual(imageTags({ variant: 'slim', branch: 'main', sha }), [
    'branch-main-slim',
    `sha-${'a'.repeat(12)}-slim`,
  ]);
  assert.equal(branchSlug(`-${'x'.repeat(200)}`).length, 80);
  assert.throws(
    () => imageTags({ version: '1.0.0-rc.1', distTag: 'latest' }),
    /prerelease cannot be published as latest/,
  );
  assert.throws(() => imageTags({ version: '0.9.9', distTag: 'beta' }), /Unknown npm dist-tag beta/);
  assert.throws(() => imageTags({ version: 'v0.9.9', distTag: 'latest' }), /Invalid release version/);
  assert.throws(() => imageTags({ branch: 'main', sha: 'abc' }), /full commit SHA/);
  assert.throws(() => imageTags({ branch: '///', sha }), /branch name is required/);
  assert.throws(() => imageTags({ variant: 'edge', branch: 'main', sha }), /Unknown variant edge/);
  assert.deepEqual(VARIANTS.msedge.platforms, ['linux/amd64'], 'Edge for Linux is published for amd64 only');
});

test('the build context admits every packed file, the container scripts and nothing local', () => {
  const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const rules = read('.dockerignore')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  assert.equal(rules[0], '*', 'an allowlist starts by excluding everything');
  const allowed = new Set(rules.filter((rule) => rule.startsWith('!')).map((rule) => rule.slice(1).replace(/\/$/, '')));
  const { files } = JSON.parse(read('package.json'));
  for (const entry of files) assert.ok(allowed.has(entry.replace(/\/$/, '')), `.dockerignore admits ${entry}`);
  for (const manifest of ['package.json', 'package-lock.json', 'paqvilo-lock.json', '.npmrc'])
    assert.ok(allowed.has(manifest), manifest);
  const dockerfile = read('Dockerfile');
  for (const [, sources] of dockerfile.matchAll(/^COPY (?!--from)(.+) \S+$/gm))
    for (const source of sources.split(' ').filter((part) => part !== '.'))
      assert.ok(allowed.has(source), `.dockerignore admits ${source}, which the Dockerfile copies`);
  // Local state and secrets are excluded after every folder is admitted, so they stay out of admitted folders too.
  const lastAdmitted = rules.findLastIndex((rule) => rule.startsWith('!') && rule !== '!**/.env.example');
  for (const excluded of ['**/node_modules', '**/.paqvilo', '**/.env', '**/.env.*', '**/paqvilo.config.local.yml'])
    assert.ok(rules.indexOf(excluded) > lastAdmitted, excluded);
});

test(
  'the image smoke test removes its container when Docker cannot start it',
  { skip: process.platform === 'win32' && 'the stand-in docker command is a POSIX script' },
  (t) => {
    const bin = tempDirSync('paqvilo-docker-smoke-');
    t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
    const calls = path.join(bin, 'calls');
    const image = {
      Config: {
        User: 'node',
        Entrypoint: ['tini'],
        Healthcheck: { Test: ['healthcheck.mjs'] },
        ExposedPorts: { '8787/tcp': {} },
        Labels: { 'org.opencontainers.image.source': 'https://github.com/invented/invented' },
        Env: [],
      },
    };
    // Starts every short command; refuses the demo container as Docker does when a published port is taken.
    const script = `#!/bin/sh
echo "$*" >> '${calls}'
case "$*" in
  'image inspect'*) echo '${JSON.stringify([image])}' ;;
  *--version) echo 1.2.3 ;;
  *'touch /workspace'*) exit 1 ;;
  'run -d'*) echo 'ports are not available' >&2; exit 125 ;;
esac
`;
    fs.writeFileSync(path.join(bin, 'docker'), script, { mode: 0o755 });
    const result = spawnSync(
      process.execPath,
      ['scripts/docker-smoke.mjs', '--image', 'invented', '--variant', 'slim', '--version', '1.2.3'],
      {
        cwd: path.resolve(import.meta.dirname, '..'),
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /ports are not available/);
    const commands = fs.readFileSync(calls, 'utf8').split('\n');
    const name = /--name (\S+)/.exec(commands.find((command) => command.startsWith('run -d')))[1];
    assert.ok(commands.includes(`rm -f ${name}`), commands.join('\n'));
  },
);
