// Whether an address is served by Mirage, and by which one: the runtime's identity document (GET /.well-known/paqvilo,
// mirage/docs/runtime-identity.md). Mirage answers only on loopback addresses (a container, another machine or a VM is
// reached through a port forward that keeps 127.0.0.1), so only those are asked: a live portal never gets the request.
import { IDENTITY_PATH } from '../mirage/lib/runtime-identity.mjs';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_BYTES = 64 * 1024;
const IDENTIFY_TIMEOUT_MS = 2000;

/** Whether the address is an http(s) origin on this machine's loopback interface. */
function loopbackOrigin(address) {
  try {
    const url = new URL(address);
    return ['http:', 'https:'].includes(url.protocol) && LOOPBACK.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

const text = (value) => typeof value === 'string' && value.length > 0;

/** Whether a parsed body is a Mirage identity document of a schema this toolkit reads. */
function mirageIdentity(value) {
  return (
    value?.schemaVersion === 1 &&
    value.service === 'mirage' &&
    text(value.toolkit?.version) &&
    text(value.instance?.id) &&
    text(value.runtime?.kind)
  );
}

/**
 * Asks the address which Mirage it is. Resolves to { state, origin, identity?, detail? } and never rejects:
 * - `mirage`: a Mirage answered; `identity` is its document;
 * - `not-mirage`: something answered that is not Mirage (`detail` says what);
 * - `no-answer`: nothing answered in time;
 * - `not-loopback`: the address is not on loopback, so it was not asked.
 */
export async function identifyMirage(
  address,
  { fetch = globalThis.fetch, timeout = IDENTIFY_TIMEOUT_MS, signal } = {},
) {
  let origin;
  try {
    origin = new URL(address).origin;
  } catch {
    return { state: 'not-loopback', origin: String(address), detail: 'not a URL' };
  }
  if (!loopbackOrigin(origin)) return { state: 'not-loopback', origin };
  const limit = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
  let response;
  try {
    // A redirect is an answer about another address: it is not followed.
    response = await fetch(new URL(IDENTITY_PATH, origin), { signal: limit, redirect: 'manual', cache: 'no-store' });
  } catch (error) {
    signal?.throwIfAborted?.();
    return { state: 'no-answer', origin, detail: error?.cause?.code ?? error?.name ?? 'no answer' };
  }
  const notMirage = (detail) => {
    response.body?.cancel().catch(() => {});
    return { state: 'not-mirage', origin, detail };
  };
  if (response.status === 403) return notMirage('HTTP 403: a Mirage refuses an address other than its own');
  if (response.status !== 200) return notMirage(`HTTP ${response.status}`);
  if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) return notMirage('not JSON');
  let body;
  try {
    body = await response.text();
  } catch {
    return { state: 'no-answer', origin, detail: 'the answer did not arrive in time' };
  }
  if (body.length > MAX_BYTES) return { state: 'not-mirage', origin, detail: 'the answer is too large' };
  let identity;
  try {
    identity = JSON.parse(body);
  } catch {
    return { state: 'not-mirage', origin, detail: 'not JSON' };
  }
  if (!mirageIdentity(identity)) return { state: 'not-mirage', origin, detail: 'not a Mirage identity document' };
  return { state: 'mirage', origin, identity };
}

// C0 and C1 control characters, such as ESC and line breaks: an answer is untrusted text for a terminal.
const control = (character) => {
  const code = character.codePointAt(0);
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
};

/** The identity with every string stripped of control characters, for printing. */
export function printable(value) {
  if (typeof value === 'string')
    return Array.from(value, (character) => (control(character) ? '?' : character)).join('');
  if (Array.isArray(value)) return value.map(printable);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [printable(key), printable(item)]));
  return value;
}

const short = (commit) => (typeof commit === 'string' ? commit.slice(0, 7) : null);
const gitText = (git) => {
  if (!git?.commit) return null;
  return `${git.branch ?? 'detached'} @ ${short(git.commit)}`;
};

/** The facts a report keeps about a Mirage: what the session status and `mirage whoami --json` carry. */
export function identitySummary(identity) {
  const { instance, runtime, sources, project, toolkit } = identity;
  return {
    version: toolkit.version,
    instance: { id: instance.id, name: instance.name ?? null, startedAt: instance.startedAt ?? null },
    host: instance.hostname ?? null,
    container: instance.container ?? null,
    runtime: { kind: runtime.kind, site: runtime.site ?? null, listener: runtime.listener ?? null },
    sources: sources ? { folder: sources.folder ?? null, git: sources.git ?? null } : null,
    project: project ? { folder: project.folder ?? null, git: project.git ?? null } : null,
  };
}

/** The Paqvilo image as `name:variant`, or null. */
export function imageName(image) {
  if (!image) return null;
  return image.variant ? `${image.name}:${image.variant}` : image.name;
}

/** Where a Mirage runs: in its container (with the image and its commit), else on its host. */
function placeText(instance) {
  const container = instance.container;
  if (!container) return instance.hostname ? `on ${instance.hostname}` : null;
  const engine = container.engine === 'unknown' ? 'a container' : container.engine;
  const image = [imageName(container.image), short(container.image?.revision)].filter(Boolean).join(' ');
  return image ? `in ${engine} (${image})` : `in ${engine}`;
}

/** One line naming a Mirage: version, name, what it runs, its sources' branch and where it runs. */
export function describeMirage(identity) {
  const { instance, runtime, sources, toolkit } = printable(identity);
  const source = sources && [sources.folder, gitText(sources.git)].filter(Boolean).join(' ');
  return [
    `Mirage ${toolkit.version}`,
    instance.name && `"${instance.name}"`,
    [runtime.kind, runtime.site && `site ${runtime.site}`].filter(Boolean).join(' '),
    source && `sources ${source}`,
    placeText(instance),
    `instance ${instance.id.slice(0, 8)}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** One line per companion service that writes a log file, from a runtime's start-up receipt. */
export const companionLogLines = (receipt) =>
  Object.entries(receipt?.companionLogs ?? {}).map(([name, file]) => `log of ${name}: ${printable(file)}`);
