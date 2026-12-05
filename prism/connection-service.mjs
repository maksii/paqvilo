import fs from 'node:fs/promises';
import path from 'node:path';
import { refractProfile } from './connections.mjs';
import {
  issueMirageSecret,
  listMirageTargets,
  mirageDataverse,
  registerMirageApplication,
  revokeMirageSecret,
} from './mirage-targets.mjs';
import { prismError, readJson, writeJson } from './state.mjs';

const INTERACTIVE = new Set(['browser', 'device-code']);
const BROKERED = new Set(['mirage-application', 'client-secret']);
const POLL_MS = 5_000;
const CHECK_TIMEOUT_MS = 20_000;

/** The project folder a Mirage state or discovery file belongs to: the folder that holds its `.paqvilo`. */
function projectFolderOf(file) {
  if (typeof file !== 'string') return null;
  const parts = path.resolve(file).split(path.sep);
  const index = parts.lastIndexOf('.paqvilo');
  return index > 0 ? parts.slice(0, index).join(path.sep) || path.sep : null;
}

/** The health state a failed check leaves: sign in again, nothing answered, or another error. */
function failureState({ code, unreachable }) {
  if (/sign_in_required|account_changed|sign_in_cancelled/.test(code)) return 'signin';
  return unreachable ? 'unreachable' : 'error';
}

/** A runtime's identity that survives restarts on new ports: its state file and site. */
function runtimeKey(value) {
  if (value?.stateFile) return `${path.resolve(value.stateFile)}|${value.site ?? ''}`;
  return value?.adminUrl ? `admin|${value.adminUrl}` : null;
}

/**
 * Turns a Refract or Prism failure into a sentence a person can act on, keeping the original code. Messages never
 * contain secrets: Refract's are written for display and Prism's own carry only names.
 */
function explainFailure(error, connection) {
  const host = (() => {
    try {
      return new URL(connection.url).host;
    } catch {
      return connection.url;
    }
  })();
  const code = error?.code ?? 'error';
  // Refract reports an authority that does not answer (Prism's broker relays it as 502) as a failed token request;
  // the status says which it was.
  const unreachable =
    ['network_error', 'oauth_token_unreachable', 'oauth_authority_timeout', 'refract_timeout'].includes(code) ||
    (code === 'oauth_token_request_failed' &&
      (Number(error?.status) >= 500 || /HTTP 5\d\d/.test(error?.message ?? '')));
  if (unreachable)
    return {
      code,
      unreachable,
      message: `Nothing answered at ${host}. Check that the organization is running and the address is right.`,
    };
  const known = {
    oauth_token_request_failed: `${host} refused the credentials. Check the app id, tenant and secret.`,
    oauth_browser_sign_in_required: 'Sign in to use this connection.',
    oauth_device_sign_in_required: 'Sign in with a device code to use this connection.',
    oauth_browser_sign_in_cancelled: 'Sign-in was cancelled.',
    oauth_browser_account_changed:
      'A different account signed in. Sign in again with the account this connection uses.',
    connection_browser_unavailable: 'The browser chosen for this connection is not available. Edit the connection.',
  };
  return { code, message: known[code] ?? error?.message ?? String(error) };
}

/**
 * Prism's connection lifecycle: keeps each connection's Refract profile current, follows Mirage runtimes by identity
 * across restarts and port changes, discovers runtimes in watched folders, and reports a status it has observed.
 */
export function connectionService({
  store,
  vault,
  client,
  brokerOrigin,
  paths,
  directories = [],
  env = process.env,
  log = () => {},
}) {
  const health = new Map();
  const locks = new Map();
  // One change at a time per connection: a check, a poll, an edit and a removal never interleave, so a connection gets
  // exactly one Refract profile and one issued secret.
  function locked(id, operation) {
    const run = (locks.get(id) ?? Promise.resolve()).then(operation, operation);
    locks.set(
      id,
      run.catch(() => {}),
    );
    return run;
  }
  const watchFile = path.join(paths.root, 'watch.json');
  let targetsCache = [];
  let timer = null;
  let polling = null;

  const setHealth = (id, value) => health.set(id, { checkedAt: new Date().toISOString(), ...value });

  async function folders() {
    const saved = (await readJson(watchFile, { folders: [] })).folders ?? [];
    const connected = (await store.list()).map((item) => projectFolderOf(item.mirage?.stateFile)).filter(Boolean);
    return [...new Set([...directories, ...saved, ...connected].map((item) => path.resolve(item)))];
  }

  async function addFolder(folder) {
    if (typeof folder !== 'string' || !folder.trim()) throw prismError('Enter a folder.', 'invalid_folder', 400);
    const resolved = path.resolve(folder.trim());
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat?.isDirectory()) throw prismError(`${resolved} is not a folder.`, 'invalid_folder', 400);
    const saved = (await readJson(watchFile, { folders: [] })).folders ?? [];
    if (!saved.includes(resolved)) await writeJson(watchFile, { folders: [...saved, resolved] });
    await poll();
    return folders();
  }

  async function removeFolder(folder) {
    const saved = (await readJson(watchFile, { folders: [] })).folders ?? [];
    await writeJson(watchFile, { folders: saved.filter((item) => item !== path.resolve(folder)) });
    return folders();
  }

  async function sync(connection) {
    const profile = refractProfile(connection, { brokerOrigin });
    const id = connection.refract?.connectionId;
    if (id) {
      try {
        await client.connections.update(id, profile);
        return connection;
      } catch (error) {
        if (error.code !== 'connection_not_found') throw error;
      }
    }
    return store.annotate(connection.id, { refractConnectionId: (await client.connections.create(profile)).id });
  }

  /** The running target for a Mirage connection: same identity first, then the same administration address. */
  function targetFor(connection, targets = targetsCache) {
    const key = runtimeKey(connection.mirage);
    return (
      targets.find((target) => target.dataverse && runtimeKey(target) === key) ??
      targets.find((target) => target.dataverse && target.adminUrl === connection.mirage?.adminUrl) ??
      null
    );
  }

  // Follows a Mirage connection to where its runtime runs now and holds a secret for this run.
  async function attach(connection, targets = targetsCache) {
    if (connection.kind !== 'mirage' || !connection.mirage?.adminUrl) return connection;
    const target = targetFor(connection, targets);
    const adminUrl = target?.adminUrl ?? connection.mirage.adminUrl;
    const dataverse = target?.dataverse ?? (await mirageDataverse(adminUrl).catch(() => null));
    if (!dataverse) {
      setHealth(connection.id, {
        state: 'offline',
        message: 'This Mirage runtime is not running. Start it again and Prism reconnects on its own.',
      });
      return connection;
    }
    if (health.get(connection.id)?.state === 'offline') health.delete(connection.id);
    let current = connection;
    if (dataverse.origin !== current.url || adminUrl !== current.mirage.adminUrl) {
      if (vault.get(current.id)?.adminUrl !== adminUrl) vault.delete(current.id);
      current = await store.annotate(current.id, { url: dataverse.origin, mirage: { adminUrl } });
      log(`${current.name} moved to ${dataverse.origin}.`);
    }
    if (current.auth.type === 'mirage-application' && !vault.get(current.id)) {
      let issued = await issueMirageSecret(adminUrl, current.auth.clientId).catch((error) => ({ error }));
      // A runtime whose state was reset no longer knows Prism's application: register a new one.
      if (issued.error?.status === 404) {
        issued = await registerMirageApplication(adminUrl).catch((error) => ({ error }));
        if (!issued.error)
          current = await store.update(current.id, {
            auth: { ...current.auth, tenantId: dataverse.tenantId, clientId: issued.appId },
          });
      }
      if (issued.error) {
        setHealth(current.id, {
          state: 'error',
          message: `Mirage refused Prism's application: ${issued.error.message}`,
        });
        return current;
      }
      vault.set(current.id, { ...issued, adminUrl });
    }
    return current;
  }

  /** Tests a connection through Refract (WhoAmI) and records what it observed. */
  async function check(connection) {
    if (!connection.refract?.connectionId) return health.get(connection.id);
    if (health.get(connection.id)?.state === 'offline' && connection.kind === 'mirage' && connection.mirage?.adminUrl)
      return health.get(connection.id);
    const variable = connection.auth.secretEnvironmentVariable;
    if (connection.auth.type === 'client-secret' && !env[variable]) {
      setHealth(connection.id, {
        state: 'error',
        code: 'connection_secret_missing',
        message: `${variable} is not set. Set it in the shell that runs Prism, then start Prism again.`,
      });
      return health.get(connection.id);
    }
    health.set(connection.id, { ...health.get(connection.id), state: 'checking' });
    try {
      const identity = await client.connections.test(connection.refract.connectionId, {
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      setHealth(connection.id, { state: 'ready', message: null, identity });
      await store.annotate(connection.id, { lastUsedAt: new Date().toISOString() });
    } catch (error) {
      const explained = explainFailure(error, connection);
      setHealth(connection.id, { state: failureState(explained), ...explained });
    }
    return health.get(connection.id);
  }

  function prepare(connection, options) {
    return locked(connection.id, async () => prepareNow(await store.get(connection.id), options));
  }

  async function prepareNow(connection, { test = true } = {}) {
    const attached = await attach(connection);
    const synced = await sync(attached);
    if (INTERACTIVE.has(synced.auth.type) && !['ready', 'checking'].includes(health.get(synced.id)?.state)) {
      setHealth(synced.id, { state: 'signin', message: 'Sign in to use this connection.' });
      return synced;
    }
    if (test && health.get(synced.id)?.state !== 'offline') await check(synced);
    return synced;
  }

  /** Rescans watched folders; follows moved runtimes and re-checks connections whose runtime came back. */
  async function poll() {
    polling ??= (async () => {
      try {
        targetsCache = await listMirageTargets({ directories: await folders() });
        for (const connection of await store.list()) {
          if (connection.kind !== 'mirage' || !connection.mirage?.adminUrl) continue;
          const target = targetFor(connection);
          const state = health.get(connection.id)?.state;
          const moved =
            target && (target.dataverse.origin !== connection.url || target.adminUrl !== connection.mirage.adminUrl);
          if (target && (moved || state === 'offline')) {
            health.delete(connection.id);
            await prepare(connection).catch((error) =>
              setHealth(connection.id, { state: 'error', message: error.message }),
            );
          } else if (!target) {
            // Not in a watched folder: its own administration address still tells whether it runs.
            const running = await mirageDataverse(connection.mirage.adminUrl).catch(() => null);
            if (running && state === 'offline') {
              health.delete(connection.id);
              await prepare(connection).catch((error) =>
                setHealth(connection.id, { state: 'error', message: error.message }),
              );
            } else if (!running && state !== 'offline')
              setHealth(connection.id, {
                state: 'offline',
                message: 'This Mirage runtime is not running. Start it again and Prism reconnects on its own.',
              });
          }
        }
      } finally {
        polling = null;
      }
    })();
    return polling;
  }

  async function targets() {
    await poll();
    const connections = await store.list();
    return targetsCache.map((target) => ({
      ...target,
      connectionId: connections.find((item) => item.kind === 'mirage' && targetFor(item, [target]))?.id ?? null,
    }));
  }

  async function connectMirage({ adminUrl, name, color }) {
    const target = (await targets()).find((item) => item.adminUrl === adminUrl);
    if (target?.connectionId) return store.get(target.connectionId);
    const dataverse = target?.dataverse ?? (await mirageDataverse(adminUrl));
    if (!dataverse)
      throw prismError(
        'This Mirage runtime does not serve the Dataverse API. Enable dataverse in its settings and restart it.',
        'mirage_dataverse_disabled',
        409,
      );
    const registered = await registerMirageApplication(adminUrl);
    const connection = await store.create({
      name: name || uniqueName(await store.list(), `Mirage · ${target?.site ?? dataverse.uniqueName ?? 'local'}`),
      kind: 'mirage',
      environment: 'local',
      url: dataverse.origin,
      color: color ?? null,
      auth: { type: 'mirage-application', tenantId: dataverse.tenantId, clientId: registered.appId },
      mirage: {
        adminUrl,
        site: target?.site ?? null,
        stateFile: target?.stateFile ?? null,
        uniqueName: dataverse.uniqueName,
      },
    });
    vault.set(connection.id, { ...registered, adminUrl });
    return prepare(connection);
  }

  /** Stores a new connection and gives it a Refract profile; a definition Refract refuses is not kept. */
  async function create(input) {
    const created = await store.create(input);
    try {
      return await prepare(created);
    } catch (error) {
      await store.remove(created.id).catch(() => {});
      health.delete(created.id);
      throw error;
    }
  }

  /** Changes a connection; Refract refusing the change puts the previous definition back. */
  async function update(id, patch) {
    const { updated, signInChanged } = await locked(id, async () => {
      const previous = await store.get(id);
      const changed = await store.update(id, patch);
      try {
        const synced = await sync(changed);
        return {
          updated: synced,
          signInChanged: JSON.stringify(previous.auth) !== JSON.stringify(synced.auth) || previous.url !== synced.url,
        };
      } catch (error) {
        await store.restore(previous);
        throw error;
      }
    });
    // An edit that keeps the address and sign-in keeps the observed status; anything else is checked again.
    if (!signInChanged) return updated;
    health.delete(id);
    return prepare(updated);
  }

  function remove(id) {
    return locked(id, () => removeNow(id));
  }

  async function removeNow(id) {
    const removed = await store.remove(id);
    const held = vault.get(id);
    if (held) await revokeMirageSecret(held.adminUrl, held.appId, held.secretId);
    vault.delete(id);
    health.delete(id);
    if (removed.refract?.connectionId) await client.connections.remove(removed.refract.connectionId).catch(() => null);
    return removed;
  }

  /** What the UI may show about a connection, with the status Prism last observed. */
  function view(connection) {
    return {
      ...connection,
      brokered: BROKERED.has(connection.auth.type),
      interactive: INTERACTIVE.has(connection.auth.type),
      health: health.get(connection.id) ?? { state: 'unchecked', message: null },
      runtime:
        connection.kind === 'mirage' && connection.mirage?.adminUrl
          ? { running: Boolean(targetFor(connection)), adminUrl: connection.mirage.adminUrl }
          : null,
    };
  }

  async function start() {
    await poll().catch((error) => log(`Mirage discovery failed: ${error.message}`));
    // Checks run in the background: Prism is usable while slow organizations answer.
    void Promise.all(
      (await store.list()).map((connection) =>
        prepare(connection).catch((error) =>
          setHealth(connection.id, { state: 'error', ...explainFailure(error, connection) }),
        ),
      ),
    );
    timer = setInterval(() => void poll().catch(() => {}), POLL_MS);
    timer.unref?.();
  }

  return {
    start,
    stop: () => clearInterval(timer),
    folders,
    addFolder,
    removeFolder,
    targets,
    connectMirage,
    create,
    update,
    prepare,
    check,
    remove,
    view,
    markSignedIn: (id) => health.delete(id),
    signedOut: (id) => setHealth(id, { state: 'signin', message: 'Sign in to use this connection.' }),
  };
}

function uniqueName(connections, base) {
  const taken = new Set(connections.map((item) => item.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let index = 2; ; index++) if (!taken.has(`${base} ${index}`.toLowerCase())) return `${base} ${index}`;
}
