#!/usr/bin/env node
// The image's HEALTHCHECK. A container that runs another command, such as `npm test`, has nothing to probe and reports
// healthy. One that serves runtimes (the demo, `mirage serve`, `mirage start`, `setup`) is healthy when
// - `mirage start`, if that is the command, has returned with every runtime ready;
// - every 127.0.0.1 listener the relay publishes accepts connections; and
// - every runtime process behind them answers HTTP on at least one of its listeners in time. A runtime also listens for
//   protocols other than HTTP (the Dataverse TDS endpoint, its state-file claim), which only have to accept.
import fs from 'node:fs/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { containerCommand, plan, READY_FILE, servesRuntimes } from './entrypoint.mjs';
import { hostNetwork, loopbackListeners, portFilter, socketOwners } from './loopback-relay.mjs';

export { socketOwners };

const PROBE_TIMEOUT_MS = 5000;

/**
 * How a listener answers an HTTP request: 'http' when a status line comes back, 'accepted' when it takes the connection
 * but says nothing HTTP in time (another protocol, or a stalled server), 'refused' when it cannot be reached. The
 * request names a host no runtime serves, so a runtime refuses it before any routing or rendering (Mirage answers 403).
 */
export function answers(port, { timeout = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let connected = false;
    let reply = '';
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      connected = true;
      socket.write('HEAD / HTTP/1.1\r\nHost: healthcheck.invalid\r\nConnection: close\r\n\r\n');
    });
    const finish = (verdict) => {
      socket.destroy();
      resolve(verdict);
    };
    socket.setTimeout(timeout, () => finish(connected ? 'accepted' : 'refused'));
    socket.on('data', (chunk) => {
      reply += chunk.toString('latin1');
      if (/^HTTP\/\d(?:\.\d)? \d{3}/.test(reply)) finish('http');
      else if (reply.length >= 12) finish('accepted');
    });
    socket.on('end', () => finish(connected ? 'accepted' : 'refused'));
    socket.on('error', () => finish(connected ? 'accepted' : 'refused'));
  });
}

/** { healthy, message } for a container started with the given entrypoint arguments. */
export async function health(
  argv,
  {
    readTable = () => fs.readFile('/proc/net/tcp', 'utf8'),
    owners = socketOwners,
    ready = () =>
      fs.access(READY_FILE).then(
        () => true,
        () => false,
      ),
    accept = () => true,
    probe = answers,
    // On the machine's own network the table also lists the machine's services, which say nothing about this container.
    shared = false,
  } = {},
) {
  if (!servesRuntimes(argv)) return { healthy: true, message: 'no runtime to check for this command' };
  if (plan(argv).kind === 'start' && !(await ready()))
    return { healthy: false, message: 'mirage start is still starting the runtimes' };
  const owner = await owners();
  const listeners = [...loopbackListeners(await readTable()).values()]
    .filter(({ port, inode }) => accept(port) && (!shared || owner.has(inode)))
    .sort((a, b) => a.port - b.port);
  if (!listeners.length) return { healthy: false, message: 'no runtime is listening yet' };
  const verdicts = await Promise.all(listeners.map(({ port }) => probe(port)));
  const refused = listeners.filter((_, index) => verdicts[index] === 'refused').map(({ port }) => port);
  if (refused.length) return { healthy: false, message: `not accepting connections on ${refused.join(', ')}` };
  // A listener whose owner is unknown stands alone, so it must answer HTTP itself.
  const processes = Map.groupBy(listeners, ({ inode, port }) => owner.get(inode) ?? `port ${port}`);
  const silent = [...processes.values()]
    .filter((group) => !group.some(({ port }) => verdicts[listeners.findIndex((entry) => entry.port === port)] === 'http'))
    .map((group) => group.map(({ port }) => port).join('/'));
  if (silent.length) return { healthy: false, message: `no HTTP answer from the runtime on ${silent.join(', ')}` };
  return {
    healthy: true,
    message: `${processes.size} runtime process(es) answering; listening on ${listeners.map(({ port }) => port).join(', ')}`,
  };
}

const started = process.argv[1] && fileURLToPath(import.meta.url) === (await fs.realpath(process.argv[1]));
if (started) {
  let result;
  try {
    const cmdline = await fs.readFile('/proc/1/cmdline', 'utf8');
    result = await health(containerCommand(cmdline.split('\0').filter(Boolean)), {
      accept: portFilter(process.env.PAQVILO_CONTAINER_RELAY_PORTS),
      shared: hostNetwork(),
    });
  } catch (error) {
    result = { healthy: false, message: error.message };
  }
  console.log(result.message);
  process.exitCode = result.healthy ? 0 : 1;
}
