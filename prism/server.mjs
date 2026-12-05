import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { BROKER_KEY_VARIABLE, ConnectionStore } from './connections.mjs';
import { connectionService } from './connection-service.mjs';
import { revokeMirageSecret } from './mirage-targets.mjs';
import { ApprovalStore, refractMethods } from './rpc.mjs';
import { SecretVault, tokenBroker } from './token-broker.mjs';
import { REFRACT_KIT_FILES, startRefract } from './refract-runtime.mjs';
import { refractClient } from './refract-client.mjs';
import { prismError, writeJson } from './state.mjs';
import { processIdentityAsync } from '../lense/process-identity.mjs';

const UI_ROOT = fileURLToPath(new URL('./ui/', import.meta.url));
const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const ADMIN_ROOT = fileURLToPath(new URL('../mirage/admin/', import.meta.url));
const SHARED_KIT = { 'ui-kit.css': 'ui-kit.css', 'shell.css': 'shell.css' };
const TYPES = {
  mjs: 'text/javascript',
  js: 'text/javascript',
  css: 'text/css',
  html: 'text/html',
  svg: 'image/svg+xml',
};
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']); // NOSONAR: Prism serves loopback only
const CONNECTION_PATH = /^\/api\/prism\/connections\/([0-9a-f-]{36})(?:\/(.+))?$/;
const DOWNLOAD_PATH = /^\/api\/refract\/files\/([0-9a-f-]{36})\/([^/]+)\/([^/]+)$/;
const UI_FILE = /^(?:[a-z0-9-]+\/)*[a-z0-9-]+\.(?:mjs|css|html|svg)$/;
const MAX_BODY = 24 * 1024 * 1024;
// Scripted original documents are srcdoc frames that inherit this policy, and the original Ribbon Workbench page runs
// on Refract's own loopback origin, hence the frame and inline allowances (see docs/design/prism.md#security).
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  'frame-src http://127.0.0.1:* data: blob:',
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

// RFC 5987 value for a filename in Content-Disposition: everything but unreserved characters is percent-encoded.
const headerValue = (name) =>
  encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.codePointAt(0).toString(16).toUpperCase()}`);
const sameSecret = (value, expected) => {
  const given = Buffer.from(String(value ?? ''));
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
};

const loopback = (name) => ['127.0.0.1', 'localhost', '[::1]'].includes(name);

function respond(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

const failure = (error) => ({
  code: error.code ?? 'prism_error',
  message: error.message,
  status: error.status ?? 500,
  details: error.details ?? null,
});

/** The request's own loopback origin; anything cross-site, non-loopback or on another port is refused. */
function requestOrigin(req) {
  let origin;
  try {
    origin = new URL(`http://${req.headers.host}`);
  } catch {
    throw prismError('Invalid Host.', 'forbidden', 403);
  }
  if (!loopback(origin.hostname) || origin.username || origin.password || origin.host !== req.headers.host)
    throw prismError('Prism accepts only loopback hosts.', 'forbidden', 403);
  if (!LOOPBACK_ADDRESSES.has(req.socket.localAddress))
    throw prismError('Prism accepts only loopback connections.', 'forbidden', 403);
  if (Number(origin.port || 80) !== req.socket.localPort) throw prismError('Incorrect Prism port.', 'forbidden', 403);
  if (req.headers.origin && req.headers.origin !== origin.origin)
    throw prismError('Cross-origin requests are refused.', 'forbidden', 403);
  const site = req.headers['sec-fetch-site'];
  const navigation = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate';
  if (site && !['same-origin', 'none'].includes(site) && !navigation)
    throw prismError('Cross-site requests are refused.', 'forbidden', 403);
  return origin.origin;
}

async function jsonBody(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
    throw prismError('Send application/json.', 'unsupported_media_type', 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw prismError('The request is too large.', 'payload_too_large', 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError('object');
    return value;
  } catch {
    throw prismError('Send a JSON object.', 'invalid_json', 400);
  }
}

async function staticFile(res, file, method) {
  const content = await fs.readFile(file).catch(() => null);
  if (!content) return false;
  res.writeHead(200, {
    'content-type': `${TYPES[path.extname(file).slice(1)]}; charset=utf-8`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': CSP,
  });
  res.end(method === 'HEAD' ? undefined : content);
  return true;
}

/**
 * Starts Prism: its loopback server, then the Refract daemon it owns, then synchronizes every stored connection into
 * Refract. Returns the URL, the runtime facts, `stopRequested` (`paqvilo prism stop` asked) and `close()`, which
 * revokes issued Mirage secrets and stops Refract.
 * `startDaemon` replaces the Refract launcher (tests use a loopback stand-in with the same contract).
 */
export async function startPrism({
  paths,
  refract,
  port = 0,
  env = process.env,
  directories = [process.cwd()],
  log = () => {},
  startDaemon = startRefract,
  signal,
}) {
  const store = new ConnectionStore(paths.connections);
  const approvals = new ApprovalStore(paths.approvals);
  const vault = new SecretVault();
  const brokerKey = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('hex');
  // The address Prism prints carries this access key; the first visit exchanges it for an HttpOnly cookie, so another
  // local process or user cannot read Prism's CSRF token or drive its API without the printed address.
  const accessKey = randomBytes(32).toString('base64url');
  const cookieValue = randomBytes(32).toString('base64url');
  let closing = false;
  let requestStop;
  const stopRequested = new Promise((resolve) => {
    requestStop = resolve;
  });
  const broker = tokenBroker({ store, vault, key: brokerKey, env });
  let daemon = null;
  let client = null;
  let methods = null;
  let connections = null;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) respond(res, error.status ?? 500, failure(error));
      else res.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  // `paqvilo prism stop` leaves this file, because Windows can only end another process, not ask it to clean up.
  await fs.rm(paths.stop, { force: true });
  const stopPoll = setInterval(() => fs.access(paths.stop).then(requestStop, () => {}), 200);
  const cookieName = `paqvilo-prism-${server.address().port}`;
  const signedIn = (req) =>
    (req.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim().split('='))
      .some(([name, value]) => name === cookieName && sameSecret(value, cookieValue));

  const verified = (req, own) => {
    const token = req.headers['x-paqvilo-prism-csrf'];
    if (
      req.headers.origin !== own ||
      typeof token !== 'string' ||
      token.length !== csrf.length ||
      !timingSafeEqual(Buffer.from(token), Buffer.from(csrf))
    )
      throw prismError('Reload Prism (invalid CSRF token or origin).', 'forbidden', 403);
  };

  const refractIdOf = (connection) => {
    if (!connection.refract?.connectionId)
      throw prismError('The connection is not synchronized with Refract.', 'connection_not_synchronized', 409);
    return connection.refract.connectionId;
  };
  const currentView = async (id) => connections.view(await store.get(id));
  const checkConnection = async ({ id }) => {
    await connections.check(await connections.prepare(await store.get(id), { test: false }));
    return [200, await currentView(id)];
  };
  // Operations on one connection, by method and action; each returns [status, body].
  const connectionActions = {
    'GET ': async ({ id }) => [200, await currentView(id)],
    'PATCH ': async ({ req, id }) => [200, connections.view(await connections.update(id, await jsonBody(req)))],
    'DELETE ': async ({ id }) => {
      await connections.remove(id);
      return [200, { id, removed: true }];
    },
    'POST check': checkConnection,
    'POST test': checkConnection,
    'POST reconnect': async ({ id }) => {
      const connection = await store.get(id);
      vault.delete(id);
      connections.markSignedIn(id);
      return [200, connections.view(await connections.prepare(connection))];
    },
    // Interactive sign-in happens in the browser Refract opens; Prism then verifies the connection end to end.
    'POST sign-in': async ({ id }) => {
      const connection = await store.get(id);
      await client.connections.browserSignIn(refractIdOf(connection), { timeoutMs: 300_000 });
      connections.markSignedIn(id);
      await connections.check(connection);
      return [200, await currentView(id)];
    },
    'POST device': async ({ id }) => [200, await client.connections.deviceBegin(refractIdOf(await store.get(id)))],
    'POST device/:attempt': async ({ id, action }) => {
      const connection = await store.get(id);
      const result = await client.connections.devicePoll(refractIdOf(connection), action.slice('device/'.length));
      if (!['pending', 'slow_down'].includes(result.status)) {
        connections.markSignedIn(id);
        await connections.check(connection);
      }
      return [200, { ...result, connection: await currentView(id) }];
    },
    'GET environments': async ({ id }) => [
      200,
      await client.connections.environments(refractIdOf(await store.get(id))),
    ],
  };

  async function connectionRoute(req, res, own, id, action = '') {
    if (req.method !== 'GET') verified(req, own);
    const run = connectionActions[`${req.method} ${action.startsWith('device/') ? 'device/:attempt' : action}`];
    if (!run) throw prismError('Unknown connection operation.', 'not_found', 404);
    const [status, body] = await run({ req, id, action });
    return respond(res, status, body);
  }

  // API routes matched exactly; `verify` routes change state and need the CSRF token and the page's own origin.
  const apiRoutes = {
    'GET /api/prism/connections': { run: async () => [200, (await store.list()).map(connections.view)] },
    'POST /api/prism/connections': {
      verify: true,
      run: async (req) => [201, connections.view(await connections.create(await jsonBody(req)))],
    },
    // Reads a Dataverse connection string into a connection draft; an embedded secret is never returned or kept.
    'POST /api/prism/connections/parse': {
      verify: true,
      run: async (req) => {
        const { connectionString } = await jsonBody(req);
        if (typeof connectionString !== 'string' || !connectionString.trim())
          throw prismError('Paste a connection string.', 'invalid_connection_string', 400);
        return [200, await client.connections.stringPreview({ connectionString })];
      },
    },
    'GET /api/prism/browsers': { run: async () => [200, await client.connections.browsers()] },
    'GET /api/prism/mirage/targets': {
      run: async () => [200, { targets: await connections.targets(), folders: await connections.folders() }],
    },
    'POST /api/prism/mirage/connect': {
      verify: true,
      run: async (req) => [201, connections.view(await connections.connectMirage(await jsonBody(req)))],
    },
    'POST /api/prism/mirage/folders': {
      verify: true,
      run: async (req) => {
        const { folder, remove } = await jsonBody(req);
        return [
          200,
          { folders: remove ? await connections.removeFolder(folder) : await connections.addFolder(folder) },
        ];
      },
    },
    'POST /api/refract/rpc': {
      verify: true,
      run: async (req) => {
        const { method, params = {} } = await jsonBody(req);
        if (typeof method !== 'string' || !Object.hasOwn(methods, method))
          throw prismError(`Unknown method ${String(method)}.`, 'method_not_found', 404);
        if (!params || typeof params !== 'object' || Array.isArray(params))
          throw prismError('params must be an object.', 'invalid_params', 400);
        return [200, { result: (await methods[method](params)) ?? null }];
      },
    },
  };

  /** The file a GET serves from Prism's UI, the Refract renderer kit or the shared workspace kit, if any. */
  function staticSource(pathname) {
    if (pathname === '/') return path.join(UI_ROOT, 'index.html');
    if (pathname.startsWith('/app/') && UI_FILE.test(pathname.slice(5))) return path.join(UI_ROOT, pathname.slice(5));
    const kitFile = pathname.startsWith('/kit/') ? pathname.slice(5) : null;
    if (kitFile && refract.kitDirectory && [...REFRACT_KIT_FILES, 'live-controls.css'].includes(kitFile))
      return path.join(refract.kitDirectory, kitFile);
    const shared = pathname.startsWith('/ui-kit/') ? pathname.slice(8) : null;
    if (shared && Object.hasOwn(SHARED_KIT, shared)) return path.join(ADMIN_ROOT, SHARED_KIT[shared]);
    return null;
  }

  // The printed address carries the access key once; it becomes an HttpOnly cookie and leaves the address bar.
  function acceptAccessKey(res, url) {
    const headers = { location: '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
    if (sameSecret(url.searchParams.get('key'), accessKey))
      headers['set-cookie'] = `${cookieName}=${cookieValue}; Path=/; HttpOnly; SameSite=Strict`;
    res.writeHead(302, headers);
    res.end();
  }

  const statusBody = () => ({
    csrf,
    version: VERSION,
    refract: {
      ready: Boolean(daemon),
      status: daemon?.status ?? null,
      hostStaged: refract.hostStaged,
      kit: Boolean(refract.kitDirectory),
      root: refract.root,
    },
    state: paths.root,
  });

  async function download(res, [, sessionId, kind, name]) {
    const upstream = await client.sessions.file(sessionId, decodeURIComponent(kind), decodeURIComponent(name));
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${headerValue(decodeURIComponent(name))}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    await pipeline(upstream, res).catch(() => res.destroy());
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://prism.invalid'); // NOSONAR: a base to parse the path, never requested
    const { pathname } = url;
    if (await broker(req, res, pathname)) return;
    if (closing) throw prismError('Prism is stopping.', 'prism_stopping', 503);
    const own = requestOrigin(req);
    if (pathname === '/' && req.method === 'GET' && url.searchParams.has('key')) return acceptAccessKey(res, url);
    const file = ['GET', 'HEAD'].includes(req.method) ? staticSource(pathname) : null;
    if (file && (await staticFile(res, file, req.method))) return;
    if (pathname.startsWith('/api/') && !signedIn(req))
      throw prismError(
        'Open Prism from the address paqvilo prism dev printed (it carries this run’s access key).',
        'prism_sign_in_required',
        401,
      );
    return apiRoute(req, res, pathname, own);
  }

  async function apiRoute(req, res, pathname, own) {
    if (pathname === '/api/prism/status' && req.method === 'GET') return respond(res, 200, statusBody());
    if (!daemon) throw prismError('Refract is starting.', 'refract_starting', 503);
    const route = apiRoutes[`${req.method} ${pathname}`];
    if (route) {
      if (route.verify) verified(req, own);
      const [status, body] = await route.run(req, res);
      return respond(res, status, body);
    }
    const connection = CONNECTION_PATH.exec(pathname);
    if (connection) return connectionRoute(req, res, own, connection[1], connection[2]);
    const saved = req.method === 'GET' ? DOWNLOAD_PATH.exec(pathname) : null;
    if (saved) return download(res, saved);
    throw prismError('Unknown Prism endpoint.', 'not_found', 404);
  }

  async function close() {
    closing = true;
    clearInterval(stopPoll);
    connections?.stop();
    for (const [, held] of vault.values()) await revokeMirageSecret(held.adminUrl, held.appId, held.secretId);
    await daemon?.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(paths.session, { force: true });
    await fs.rm(paths.stop, { force: true });
  }

  try {
    log(`Starting Refract from ${refract.root}…`);
    daemon = await startDaemon({
      signal,
      refract,
      data: paths.refractData,
      run: paths.run,
      logs: paths.logs,
      env: { [BROKER_KEY_VARIABLE]: brokerKey },
    });
    client = refractClient(daemon.endpoint);
    methods = refractMethods({ client, approvals });
    connections = connectionService({ store, vault, client, brokerOrigin: origin, paths, directories, env, log });
    await connections.start();
    const [identity, refractIdentity] = await Promise.all(
      [process.pid, daemon.pid].map((pid) => processIdentityAsync(pid)),
    );
    await writeJson(paths.session, {
      schemaVersion: 1,
      pid: process.pid,
      identity,
      url: `${origin}/?key=${accessKey}`,
      refractPid: daemon.pid,
      refractIdentity,
      startedAt: new Date().toISOString(),
    });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
  return {
    url: `${origin}/?key=${accessKey}`,
    origin,
    refract: { endpoint: daemon.endpoint, pid: daemon.pid, status: daemon.status },
    daemonExit: daemon.exited,
    stopRequested,
    close,
  };
}
