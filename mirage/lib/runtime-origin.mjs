// `${origin}` in a CLR plug-in rewrite and in a local environment variable names the runtime's own origin, so a plug-in can
// call a pack endpoint of the same process. Seed rows, bound site settings and the outbound policy are read while the host
// starts, long before its HTTP server can answer. With `port: 0` a bare listener therefore takes the port first and the
// HTTP server adopts its socket, so the port never returns to the system in between.
import net from 'node:net';
import { runtimePort } from './runtime-port.mjs';

const ORIGIN = '${origin}';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const named = (value) => typeof value === 'string' && value.includes(ORIGIN);
const listOf = (value) => (Array.isArray(value) ? value : []);

/**
 * `{ listenOptions, bound, profile, written }`: what the HTTP server listens on, where it reports its origin, the resolver
 * of a deployment profile's variables, and the settings as the caller wrote them.
 */
export const OWN_ORIGIN = Symbol('ownOrigin');

/** The origin of an HTTPS address without credentials, which alone can be a reference origin; null for any other value. */
export const httpsOrigin = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
};

const listenerOrigin = (host, port) => `http://${host === '::1' ? '[::1]' : host}:${port}`;

/** A rewrite destination with a leading `${origin}/` replaced. Any other use stays, and fails the URL check. */
export const destinationAtOrigin = (to, origin) =>
  origin && typeof to === 'string' && to.startsWith(`${ORIGIN}/`) ? origin + to.slice(ORIGIN.length) : to;

function variablesAtOrigin(variables, origin) {
  if (!Object.values(variables ?? {}).some(named)) return variables;
  return Object.fromEntries(
    Object.entries(variables).map(([name, value]) => [name, named(value) ? value.replaceAll(ORIGIN, origin) : value]),
  );
}

function outboundAtOrigin(outbound, origin) {
  if (!Array.isArray(outbound?.rewrites)) return outbound;
  const rewrites = outbound.rewrites.map((rule) => rule && { ...rule, to: destinationAtOrigin(rule.to, origin) });
  return { ...outbound, rewrites };
}

const namesOrigin = ({ pluginOutbound, environmentVariables, personaInstance }) =>
  listOf(pluginOutbound?.rewrites).some((rule) => named(rule?.to)) ||
  [environmentVariables, personaInstance?.environmentVariables].some((map) => Object.values(map ?? {}).some(named));

/** Takes the port now. `listenOptions` hands the socket to the HTTP server; `close` releases a socket no server took. */
async function reserveOrigin(host, port) {
  if (port !== 0) return { origin: listenerOrigin(host, port), listenOptions: () => ({ host, port }), close() {} };
  const holder = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    holder.once('error', reject);
    holder.listen({ host, port: 0 }, resolve);
  });
  let taken = false;
  return {
    origin: listenerOrigin(host, holder.address().port),
    listenOptions() {
      taken = true;
      return holder;
    },
    close: () => (taken ? undefined : new Promise((resolve) => holder.close(resolve))),
  };
}

/** Runs `start` with every `${origin}` of its options resolved; options that name none pass through unchanged. */
export async function atOwnOrigin(options, start) {
  const host = options.host ?? '127.0.0.1';
  // The runtime itself refuses another host.
  if (options[OWN_ORIGIN] || !LOOPBACK_HOSTS.has(host)) return start(options);
  let reserving, reserved, bound;
  const originOf = async () => {
    if (bound) return bound;
    reserving ??= reserveOrigin(host, runtimePort(options.port, 0));
    reserved = await reserving;
    return reserved.origin;
  };
  const ownOrigin = {
    // Null while nothing named the origin: the HTTP server then binds as usual.
    listenOptions: () => reserved?.listenOptions() ?? null,
    bound: (origin) => (bound = origin),
    // A deployment profile file is read during the start and again when the administrator selects another profile.
    async profile(active) {
      if (!Object.values(active?.environmentVariables ?? {}).some(named)) return active;
      return { ...active, environmentVariables: variablesAtOrigin(active.environmentVariables, await originOf()) };
    },
  };
  try {
    if (!namesOrigin(options)) return await start({ ...options, [OWN_ORIGIN]: ownOrigin });
    const { pluginOutbound, environmentVariables, personaInstance } = options;
    const origin = await originOf();
    return await start({
      ...options,
      pluginOutbound: outboundAtOrigin(pluginOutbound, origin),
      environmentVariables: variablesAtOrigin(environmentVariables, origin),
      ...(personaInstance && {
        personaInstance: {
          ...personaInstance,
          environmentVariables: variablesAtOrigin(personaInstance.environmentVariables, origin),
        },
      }),
      [OWN_ORIGIN]: { ...ownOrigin, written: { pluginOutbound, environmentVariables } },
    });
  } finally {
    await reserved?.close();
  }
}
