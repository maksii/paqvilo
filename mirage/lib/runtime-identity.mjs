// Which Mirage this is: the document every listener of a runtime answers at GET /.well-known/paqvilo
// (mirage/docs/runtime-identity.md). It tells a tool, a browser or a person which toolkit version serves the address,
// which instance (its id and optional name), what it runs (runtime kind, site, sources and their Git branch and commit)
// and where (host name, container). It never holds a token, a secret, an environment variable's value other than the
// instance name, an absolute path or a Git remote, so it can be answered to any client that can reach the listener.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitHead } from '../../lense/git.mjs';

export const IDENTITY_PATH = '/.well-known/paqvilo';
const IDENTITY_SCHEMA_VERSION = 1;
const INSTANCE_NAME_VARIABLE = 'PAQVILO_MIRAGE_NAME';
// What the Docker image records about itself when it is built (Dockerfile); absent outside that image.
const IMAGE_FILE = '/opt/paqvilo-container/image.json';

// A printable label: letters, digits and a few separators, so it is safe in a log line, a header and a file name.
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._:/@+#-]{0,79}$/u;
const VARIANTS = new Set(['browser', 'slim', 'msedge']);
const REVISION = /^[0-9a-f]{7,64}$/;
// A Git answer is reused this long, and waited for at most GIT_WAIT_MS: a slow or busy repository never holds a request.
const GIT_TTL_MS = 10_000;
const GIT_WAIT_MS = 2_000;

let version;
export const toolkitVersion = () =>
  (version ??= JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version);

/** The instance name from PAQVILO_MIRAGE_NAME, or null; a name that is not a short printable label is refused. */
function instanceName(env = process.env) {
  const value = env[INSTANCE_NAME_VARIABLE]?.trim();
  if (!value) return null;
  if (!NAME.test(value))
    throw new Error(
      `${INSTANCE_NAME_VARIABLE} must be 1 to 80 letters, digits, spaces or . _ : / @ + # -, starting with a letter or digit.`,
    );
  return value;
}

/** The image record of the Docker image (IMAGE_FILE), with only the fields it may hold; null when it is not one. */
function imageRecord(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || value.name !== 'paqvilo') return null;
  return {
    name: 'paqvilo',
    variant: VARIANTS.has(value.variant) ? value.variant : null,
    revision: REVISION.test(value.revision ?? '') ? value.revision : null,
  };
}

/**
 * The container this process runs in, or null on a host: the engine its marker file names (Docker's /.dockerenv,
 * Podman's /run/.containerenv; Kubernetes sets KUBERNETES_SERVICE_HOST in every container) and the Paqvilo image record.
 */
function detectContainer({
  platform = process.platform,
  env = process.env,
  exists = fs.existsSync,
  read = (file) => fs.readFileSync(file, 'utf8'),
} = {}) {
  if (platform !== 'linux') return null;
  let image = null;
  try {
    image = imageRecord(read(IMAGE_FILE));
  } catch {
    // not the Paqvilo image
  }
  let engine = null;
  if (exists('/.dockerenv')) engine = 'docker';
  else if (exists('/run/.containerenv')) engine = 'podman';
  else if (env.KUBERNETES_SERVICE_HOST) engine = 'kubernetes';
  if (!engine && !image) return null;
  return { engine: engine ?? 'unknown', image };
}

/** The Git branch and commit of a folder, reused for GIT_TTL_MS; null outside a repository or when Git is slow. */
function gitState(folder, { head, now }) {
  let value = null,
    at = -Infinity,
    pending = null;
  const read = () =>
    head(folder)
      .then(
        (found) => (found ? { branch: found.branch, commit: found.commit } : null),
        () => null,
      )
      .then((found) => {
        value = found;
        at = now();
        pending = null;
        return found;
      });
  return async () => {
    if (!folder) return null;
    if (now() - at < GIT_TTL_MS) return value;
    pending ??= read();
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(value), GIT_WAIT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([pending, late]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * The identity of one runtime. `document({ listener, origins, runtime })` builds the answer of the listener that
 * received the request; `instance()` is the block status and start reports carry.
 * @param {{ kind: string, site?: string|null, sourceDir?: string|null, projectRoot?: string|null,
 *   configFile?: string|null }} options
 */
export function createRuntimeIdentity({
  kind,
  site = null,
  sourceDir = null,
  projectRoot = null,
  configFile = null,
  env = process.env,
  now = Date.now,
  id = randomUUID(),
  head = gitHead,
  // Test seams of the container detection (detectContainer): the platform and the marker files.
  platform = process.platform,
  files = {},
  hostname = os.hostname(),
} = {}) {
  const container = detectContainer({ platform, env, ...files });
  const name = instanceName(env);
  const startedAt = now();
  const sourcesGit = gitState(sourceDir, { head, now });
  // A project folder that is the source folder is one repository: it is read once.
  const projectGit = projectRoot && projectRoot !== sourceDir ? gitState(projectRoot, { head, now }) : sourcesGit;
  const instance = () => ({
    id,
    name,
    startedAt: new Date(startedAt).toISOString(),
    hostname,
    pid: process.pid,
    container,
  });
  const uptimeSeconds = () => Math.max(0, Math.floor((now() - startedAt) / 1000));
  return {
    id,
    name,
    instance,
    uptimeSeconds,
    async document({ listener, origins = {}, runtime = {} } = {}) {
      const [sources, project] = await Promise.all([sourcesGit(), projectRoot ? projectGit() : null]);
      return {
        schemaVersion: IDENTITY_SCHEMA_VERSION,
        service: 'mirage',
        toolkit: { name: 'paqvilo', version: toolkitVersion() },
        instance: { ...instance(), uptimeSeconds: uptimeSeconds() },
        runtime: { kind, site, listener, ...runtime, origins },
        sources: sourceDir ? { folder: path.basename(sourceDir), git: sources } : null,
        project: projectRoot
          ? { folder: path.basename(projectRoot), config: configFile ? path.basename(configFile) : null, git: project }
          : null,
      };
    },
  };
}

/** Whether the request asks for the identity document (any query string is ignored). */
export function identityRequest(req) {
  return (req.url ?? '').split('?', 1)[0] === IDENTITY_PATH;
}

const HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  // Another site's page cannot embed it either; without CORS headers it cannot read it.
  'cross-origin-resource-policy': 'same-origin',
};

/** Answers GET and HEAD with the document `describe()` builds; other methods get 405. */
export async function answerIdentity(req, res, describe) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...HEADERS, allow: 'GET, HEAD', 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET or HEAD.' } }));
    return;
  }
  const body = `${JSON.stringify(await describe(), null, 2)}\n`;
  res.writeHead(200, {
    ...HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}
