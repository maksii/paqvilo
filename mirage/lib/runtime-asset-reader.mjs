// The captured static files of a running local runtime, read over HTTP where a check would otherwise need the runtime's
// own asset cache object (native-network-baseline.mjs).
import { isLoopbackUrl } from './loopback-url.mjs';

const MAX_BYTES = 16 * 1024 * 1024;

async function readBytes(url) {
  // A redirect could leave this machine, so it counts as a missing file.
  const response = await fetch(url, { redirect: 'manual' });
  if (response.status !== 200) {
    await response.body?.cancel();
    return null;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  return { headers: Object.fromEntries(response.headers), body: Buffer.concat(chunks) };
}

/**
 * `{ origin, configurations, get(path) }` of the runtime at a loopback origin: the live origin its captures belong to, its
 * rich text configurations, and what it answers for a captured path now.
 */
export async function runtimeAssetReader(localOrigin) {
  if (!isLoopbackUrl(localOrigin)) throw new Error('The runtime address must be a loopback origin.');
  const state = await readBytes(new URL('/_sim/api/state?summary=1', localOrigin));
  if (!state) throw new Error('The address does not answer as a local runtime.');
  const { config } = JSON.parse(state.body.toString('utf8'));
  const configurations = config?.shellProfile?.richTextConfigurations ?? [];
  // A captured configuration has a name of its own in the cache; the runtime serves it at the address of the web file.
  const served = new Map(configurations.map((entry) => [entry.cachePath, entry.url]));
  return {
    origin: config?.live?.origin ?? null,
    configurations,
    get: (path) => readBytes(new URL(served.get(path) ?? path, localOrigin)),
  };
}
