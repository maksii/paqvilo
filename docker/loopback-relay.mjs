// Mirrors the container's 127.0.0.1 TCP listeners onto the container's own network addresses, port for port.
//
// Mirage and the setup workspace bind loopback only and answer only a loopback Host header. Docker publishes a port to
// the container's network address, never to its loopback. With this relay, a port published as 127.0.0.1:P:P reaches
// the loopback listener P unchanged: the browser on the host still sends Host 127.0.0.1:P, and the absolute addresses
// the runtime prints (administration, apps, sign-in) stay valid on the host because their port numbers are the same.
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';

const PROC_TCP = '/proc/net/tcp';
const TCP_LISTEN = '0A';
// 127.0.0.1 as /proc/net/tcp prints it on a little-endian host. Only this address: the relay connects to 127.0.0.1,
// and other loopback listeners, such as Docker's embedded DNS on 127.0.0.11, are not the runtime's.
const LOOPBACK = '0100007F';
// In a process's environment this keeps its listeners, which authenticate nobody, inside the container (Prism's Refract).
const PRIVATE = 'PAQVILO_CONTAINER_RELAY=off';

/** The 127.0.0.1 TCP listeners in a /proc/net/tcp table: their ports and socket inodes, by port. */
export function loopbackListeners(table) {
  const listeners = new Map();
  for (const line of String(table).split('\n').slice(1)) {
    const [, local, , state, , , , , , inode] = line.trim().split(/\s+/);
    if (state !== TCP_LISTEN || !local?.includes(':')) continue;
    const [address, port] = local.split(':');
    if (address.toUpperCase() !== LOOPBACK) continue;
    const value = Number.parseInt(port, 16);
    if (value > 0) listeners.set(value, { port: value, inode: inode ?? null });
  }
  return listeners;
}

/** Ports of the 127.0.0.1 TCP listeners in a /proc/net/tcp table. */
export function loopbackListenerPorts(table) {
  return new Set(loopbackListeners(table).keys());
}

/**
 * Parses a port filter such as "8787-8799,8800-8899,9000" into a predicate. An empty or missing filter accepts every
 * port; anything else that is not a list of ports and ranges within 1-65535 is refused.
 */
export function portFilter(spec) {
  const text = String(spec ?? '').trim();
  if (!text) return () => true;
  const ranges = text.split(',').map((part) => {
    const match = /^\s*(\d{1,5})\s*(?:-\s*(\d{1,5})\s*)?$/.exec(part);
    const first = Number(match?.[1]);
    const last = Number(match?.[2] ?? match?.[1]);
    if (!match || first < 1 || last > 65535 || first > last)
      throw new Error(`Invalid port filter ${JSON.stringify(part.trim())}: use ports and ranges such as 8787-8799,9000.`);
    return [first, last];
  });
  return (port) => ranges.some(([first, last]) => port >= first && port <= last);
}

/**
 * The processes that own socket inodes, from /proc/<pid>/fd: Map inode → pid. Only processes this one may inspect are
 * listed (its own user's, in its own PID namespace), without the ones marked private.
 */
export async function socketOwners(proc = '/proc', { readlink = fs.readlink } = {}) {
  const owners = new Map();
  const pids = (await fs.readdir(proc)).filter((name) => /^\d+$/.test(name));
  await Promise.all(
    pids.map(async (pid) => {
      let descriptors;
      try {
        descriptors = await fs.readdir(`${proc}/${pid}/fd`);
      } catch {
        return; // another user's process, or one that has exited
      }
      const environment = await fs.readFile(`${proc}/${pid}/environ`, 'utf8').catch(() => null);
      if (environment === null || environment.split('\0').includes(PRIVATE)) return;
      for (const descriptor of descriptors) {
        const target = await readlink(`${proc}/${pid}/fd/${descriptor}`).catch(() => '');
        const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
        if (inode) owners.set(inode, pid);
      }
    }),
  );
  return owners;
}

/**
 * Whether this process shares the machine's own network (--network host) instead of a container's. The setting below
 * exists only in the machine's first network namespace; Docker Desktop's engine runs in another one, which has the
 * engine's bridges, as no container has.
 */
export function hostNetwork({ exists = existsSync, interfaces = () => readdirSync('/sys/class/net') } = {}) {
  if (exists('/proc/sys/net/core/netdev_max_backlog')) return true;
  try {
    return interfaces().some((name) => exists(`/sys/class/net/${name}/bridge`));
  } catch {
    return false; // no /sys, as on the macOS and Windows hosts the tests run on
  }
}

/** The container's own non-loopback IPv4 addresses, where Docker delivers published ports. */
export function containerAddresses(interfaces = os.networkInterfaces()) {
  const addresses = [];
  for (const entries of Object.values(interfaces))
    for (const entry of entries ?? [])
      if (!entry.internal && (entry.family === 'IPv4' || entry.family === 4)) addresses.push(entry.address);
  return [...new Set(addresses)];
}

function pipeTo(client, target, sockets) {
  const upstream = net.connect(target);
  sockets.add(client);
  // pipe() ends each side after the other ends and its data is flushed, so a response the runtime sends just before
  // closing still reaches the browser. Only a failure discards data.
  const fail = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on('error', fail).on('close', () => {
    sockets.delete(client);
    upstream.destroy();
  });
  upstream.on('error', fail);
  client.pipe(upstream);
  upstream.pipe(client);
}

// Closing a mirror also ends its open connections: an idle keep-alive browser connection would otherwise hold it open.
const stopMirror = ({ server, sockets }) =>
  new Promise((resolve) => {
    server.close(() => resolve());
    for (const socket of sockets) socket.destroy();
  });

/**
 * Judges new listeners: adds the inodes that no process of this container owns to `foreign`, logging each once, and the
 * others to `own`. If the owner table is unavailable, the next scan tries again before publishing anything new.
 */
async function judgeOwners(listeners, { owners, own, foreign, log }) {
  if (!listeners.length) return;
  const owner = await owners();
  if (!owner) return;
  for (const { port, inode } of listeners) {
    if (inode && owner.has(inode)) {
      own.add(inode);
      continue;
    }
    foreign.add(inode);
    log(`not relaying port ${port}: it belongs to a private process or one outside this container`);
  }
}

/**
 * Starts mirroring. Every `intervalMs` the loopback listener table is read; each new accepted port gets one mirror per
 * bind address and each port that stops listening loses its mirrors. Test seams: `readTable`, `bindHosts` and
 * `bindPort` (the mirror port for a loopback port; the same port by default).
 */
export function startLoopbackRelay({
  readTable = () => fs.readFile(PROC_TCP, 'utf8'),
  bindHosts = containerAddresses(),
  bindPort = (port) => port,
  target = '127.0.0.1',
  accept = () => true,
  // Which processes own the listeners (socketOwners), or null when the table cannot be read.
  owners = () => socketOwners().catch(() => null),
  intervalMs = 250,
  log = () => {},
} = {}) {
  const mirrors = new Map(); // loopback port -> [{ host, server, sockets }]
  const refused = new Set();
  // Listeners of processes outside this container (with --network host, the host's own): never relayed, so a host
  // database or browser debugging port is not published on the host's network addresses. Inodes, checked once each.
  const foreign = new Set();
  // Listeners of this container's processes, relayed or not: what `mirage start` is supervised by.
  const own = new Set();
  let listening = new Set();
  let closed = false,
    timer = null,
    scanning = Promise.resolve();

  const listen = (host, port) =>
    new Promise((resolve) => {
      const sockets = new Set();
      const server = net.createServer((client) => pipeTo(client, { host: target, port }, sockets));
      server.once('error', (error) => {
        // A port the container address already owns, such as a listener on 0.0.0.0, needs no mirror.
        if (!refused.has(`${host}:${port}`)) log(`not relaying ${host}:${port}: ${error.code ?? error.message}`);
        refused.add(`${host}:${port}`);
        resolve(null);
      });
      server.listen({ host, port: bindPort(port), exclusive: true }, () => {
        server.removeAllListeners('error');
        server.on('error', () => {});
        resolve({ host, server, sockets });
      });
    });

  // A mirror bound to loopback (only with a test's bindPort) shows up in the table itself and is never mirrored again.
  const mirrorPorts = () =>
    new Set(
      [...mirrors].flatMap(([port, servers]) =>
        servers.map(({ server }) => server.address()?.port).filter((mirror) => mirror != null && mirror !== port),
      ),
    );

  // Reads which loopback ports this container's processes listen on.
  async function readListeners() {
    let table;
    try {
      table = await readTable();
    } catch (error) {
      log(`cannot read the loopback listeners: ${error.message}`);
      return false;
    }
    if (closed) return false;
    const mirrored = mirrorPorts();
    const listed = [...loopbackListeners(table).values()].filter(({ port }) => !mirrored.has(port));
    const open = new Set(listed.map(({ inode }) => inode));
    for (const known of [own, foreign]) for (const inode of known) if (!open.has(inode)) known.delete(inode);
    await judgeOwners(
      listed.filter(({ inode }) => !own.has(inode) && !foreign.has(inode)),
      { owners, own, foreign, log },
    );
    if (closed) return false;
    listening = new Set(listed.filter(({ inode }) => own.has(inode)).map(({ port }) => port));
    return true;
  }

  async function scan() {
    if (!(await readListeners())) return;
    const current = new Set([...listening].filter(accept));
    for (const [port, servers] of mirrors) {
      if (current.has(port)) continue;
      mirrors.delete(port);
      await Promise.all(servers.map(stopMirror));
      if (servers.length) log(`stopped relaying port ${port}`);
    }
    for (const port of current) {
      if (mirrors.has(port)) continue;
      const servers = (await Promise.all(bindHosts.map((host) => listen(host, port)))).filter(Boolean);
      if (closed) {
        await Promise.all(servers.map(stopMirror));
        return;
      }
      mirrors.set(port, servers);
      if (servers.length) log(`relaying port ${port}`);
    }
  }

  const tick = async () => {
    scanning = scan();
    await scanning;
    if (!closed) timer = setTimeout(tick, intervalMs);
  };
  const started = tick();

  return {
    /** Settles after the first scan. */
    started,
    /** Loopback ports this container's processes listen on, relayed or not. */
    listening: () => new Set(listening),
    /** Loopback ports that currently have at least one mirror. */
    ports: () => new Set([...mirrors].filter(([, servers]) => servers.length).map(([port]) => port)),
    /** The address of a loopback port's first mirror, or null. */
    address: (port) => mirrors.get(port)?.[0]?.server.address() ?? null,
    /** Ends the relay. Returns the loopback ports this container's processes still listen on. */
    async close() {
      closed = true;
      clearTimeout(timer);
      await scanning;
      const servers = [...mirrors.values()].flat();
      mirrors.clear();
      await Promise.all(servers.map(stopMirror));
      const left = [...loopbackListeners(await readTable().catch(() => '')).values()];
      return left.filter(({ inode }) => !foreign.has(inode)).map(({ port }) => port);
    },
  };
}
