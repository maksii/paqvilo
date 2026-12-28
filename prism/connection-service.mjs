import fs from 'node:fs/promises';
import path from 'node:path';
import { refractProfile } from './connections.mjs';
import {
  issueMirageSecret,
  listMirageTargets,
  matchesMirageAuthority,
  mirageDataverse,
  registerMirageApplication,
  revokeMirageSecret,
  undoMirageRegistration,
} from './mirage-targets.mjs';
import { prismError, readJson, writeJson } from './state.mjs';

const INTERACTIVE = new Set(['browser', 'device-code']);
const BROKERED = new Set(['mirage-application', 'client-secret']);
const POLL_MS = 5_000;
const CHECK_TIMEOUT_MS = 20_000;

function sharedRegistrationRequired() {
  return prismError(
    'The sign-in authority does not match this Mirage organization. Check the linked app registration or reconnect to the standalone runtime.',
    'mirage_shared_registration_required',
    409,
  );
}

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
    [
      'network_error',
      'organization_unreachable',
      'organization_timeout',
      'oauth_token_unreachable',
      'oauth_authority_timeout',
      'refract_timeout',
    ].includes(code) ||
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
  const shutdown = new AbortController();
  const { signal } = shutdown;
  // One change at a time per connection: a check, a poll, an edit and a removal never interleave, so a connection gets
  // exactly one Refract profile and one issued secret.
  async function locked(id, operation) {
    const run = (locks.get(id) ?? Promise.resolve()).then(() => {
      signal.throwIfAborted();
      return operation();
    });
    const settled = run.catch(() => {});
    locks.set(id, settled);
    try {
      return await run;
    } finally {
      if (locks.get(id) === settled) locks.delete(id);
    }
  }
  const watchFile = path.join(paths.root, 'watch.json');
  let targetsCache = [];
  let timer = null;
  let polling = null;

  const setHealth = (id, value) => health.set(id, { checkedAt: new Date().toISOString(), ...value });

  async function fixedFolders() {
    // --state and project.stateFile can place the file outside the folder where Mirage announces itself.
    const connected = (await store.list())
      .map((item) => item.mirage?.projectFolder ?? projectFolderOf(item.mirage?.stateFile))
      .filter(Boolean);
    return [...new Set([...directories, ...connected].map((item) => path.resolve(item)))];
  }

  async function folders() {
    const saved = (await readJson(watchFile, { folders: [] })).folders ?? [];
    return [...new Set([...(await fixedFolders()), ...saved])];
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
    if (typeof folder !== 'string' || !folder.trim()) throw prismError('Enter a folder.', 'invalid_folder', 400);
    const saved = (await readJson(watchFile, { folders: [] })).folders ?? [];
    await writeJson(watchFile, { folders: saved.filter((item) => item !== path.resolve(folder)) });
    await poll();
    return folders();
  }

  async function removeProfile(id) {
    await client.connections.remove(id, { signal }).catch((error) => {
      if (error.code !== 'connection_not_found') throw error;
    });
  }

  async function syncProfile(connection, replace = false) {
    const profile = refractProfile(connection, { brokerOrigin });
    const id = connection.refract?.connectionId;
    if (id && !replace) {
      try {
        await client.connections.update(id, profile, { signal });
        return id;
      } catch (error) {
        if (error.code !== 'connection_not_found') throw error;
      }
    }
    return (await client.connections.create(profile, { signal })).id;
  }

  async function sync(connection) {
    const id = await syncProfile(connection);
    if (id === connection.refract?.connectionId) return connection;
    try {
      return await store.annotate(connection.id, { refractConnectionId: id });
    } catch (error) {
      await client.connections.remove(id).catch(() => {});
      throw error;
    }
  }

  /** A known state file takes precedence even if another runtime reuses the old listener. */
  function targetFor(connection, targets = targetsCache) {
    const key = runtimeKey(connection.mirage);
    return (
      targets.find(
        (target) =>
          target.dataverse &&
          (connection.mirage?.stateFile ? runtimeKey(target) === key : target.adminUrl === connection.mirage?.adminUrl),
      ) ?? null
    );
  }

  async function probe(connection) {
    const { adminUrl, stateFile } = connection.mirage;
    if (targetsCache.some((target) => target.adminUrl === adminUrl)) return null;
    return mirageDataverse(adminUrl, { stateFile }).catch(() => null);
  }

  async function retire(id, adminUrl) {
    const held = vault.get(id);
    if (!held) return;
    vault.delete(id);
    await revokeMirageSecret(adminUrl ?? held.adminUrl, held.appId, held.secretId, { stateFile: held.stateFile });
  }

  // Use discovery only to locate the listener. It may have changed state or sign-in authority since the last poll.
  async function currentRuntime(connection) {
    const target = targetFor(connection);
    const adminUrl = target?.adminUrl ?? connection.mirage.adminUrl;
    const { stateFile } = connection.mirage;
    const dataverse = target
      ? await mirageDataverse(adminUrl, { stateFile }).catch(() => null)
      : await probe(connection);
    return { adminUrl, dataverse };
  }

  // Follows a Mirage connection to where its runtime runs now and holds a secret for this run.
  async function attach(connection, { reconnect = false } = {}) {
    if (connection.kind !== 'mirage' || !connection.mirage?.adminUrl) return connection;
    const { adminUrl, dataverse } = await currentRuntime(connection);
    if (!dataverse) {
      setHealth(connection.id, {
        state: 'offline',
        message: 'This Mirage runtime is not running. Start it again and Prism reconnects on its own.',
      });
      return connection;
    }
    if (!matchesMirageAuthority(dataverse, connection.auth)) {
      const error = sharedRegistrationRequired();
      setHealth(connection.id, { state: 'error', code: error.code, message: error.message });
      throw error;
    }
    const resumed = health.get(connection.id)?.state === 'offline';
    if (resumed) health.delete(connection.id);
    let current = connection;
    const moved = dataverse.origin !== current.url || adminUrl !== current.mirage.adminUrl;
    if (moved || resumed || reconnect) {
      // The persisted app moved with its state file. Retire the old secret at the matched listener.
      await retire(current.id, adminUrl);
      current = await store.annotate(current.id, { url: dataverse.origin, mirage: { adminUrl }, rotateBroker: true });
      if (moved) log(`${current.name} moved to ${dataverse.origin}.`);
    }
    if (current.auth.type === 'mirage-application' && !vault.get(current.id))
      return renewApplication(current, dataverse.tenantId);
    return current;
  }

  async function renewApplication(current, tenantId) {
    const { adminUrl, stateFile } = current.mirage;
    let issued = await issueMirageSecret(adminUrl, current.auth.clientId, { stateFile }).catch((error) => ({
      error,
    }));
    // A runtime whose state was reset no longer knows Prism's application: register a new one.
    if (issued.error?.status === 404) {
      issued = await registerMirageApplication(adminUrl, { stateFile }).catch((error) => ({ error }));
      if (!issued.error) {
        try {
          current = await store.update(current.id, {
            auth: { ...current.auth, tenantId, clientId: issued.appId },
          });
        } catch (error) {
          await undoMirageRegistration(adminUrl, issued.appId, stateFile);
          throw error;
        }
      }
    }
    if (issued.error) {
      setHealth(current.id, {
        state: 'error',
        message: `Mirage refused Prism's application: ${issued.error.message}`,
      });
      return current;
    }
    vault.set(current.id, { ...issued, adminUrl, stateFile });
    if (current.auth.tenantId !== tenantId)
      current = await store.update(current.id, { auth: { ...current.auth, tenantId } });
    return current;
  }

  /** Tests a connection through Refract (WhoAmI) and records what it observed. */
  async function checkNow(connection) {
    if (!connection.refract?.connectionId) return health.get(connection.id);
    if (health.get(connection.id)?.state === 'offline' && connection.kind === 'mirage' && connection.mirage?.adminUrl)
      return health.get(connection.id);
    const variable = connection.auth.secretEnvironmentVariable;
    if (connection.auth.type === 'mirage-application' && !vault.get(connection.id)) {
      if (health.get(connection.id)?.state !== 'error')
        setHealth(connection.id, { state: 'error', message: 'Reconnect this Mirage application to obtain a secret.' });
      return health.get(connection.id);
    }
    if (connection.auth.type === 'client-secret' && (typeof env[variable] !== 'string' || !env[variable])) {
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
        signal: AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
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

  async function prepareNow(connection, { test = true, reconnect = false } = {}) {
    const attached = await attach(connection, { reconnect });
    const synced = await sync(attached);
    if (INTERACTIVE.has(synced.auth.type) && !['ready', 'checking'].includes(health.get(synced.id)?.state)) {
      setHealth(synced.id, { state: 'signin', message: 'Sign in to use this connection.' });
      return synced;
    }
    if (test && health.get(synced.id)?.state !== 'offline') await checkNow(synced);
    return synced;
  }

  async function follow(id, previous) {
    const connection = await store.get(id);
    if (!connection.mirage?.adminUrl) return;
    const target = targetFor(connection);
    const last = targetFor(connection, previous);
    const running = target?.dataverse ?? (await probe(connection));
    const offline = health.get(id)?.state === 'offline';
    if (!running) {
      if (!offline)
        setHealth(id, {
          state: 'offline',
          message: 'This Mirage runtime is not running. Start it again and Prism reconnects on its own.',
        });
      return;
    }
    const moved = running.origin !== connection.url || (target && target.adminUrl !== connection.mirage.adminUrl);
    const restarted =
      target &&
      last &&
      (target.pid !== last.pid ||
        JSON.stringify(target.dataverse.trustedAuthority) !== JSON.stringify(last.dataverse.trustedAuthority));
    if (moved || offline || restarted) await prepareNow(connection, { reconnect: restarted });
  }

  /** Rescans watched folders; follows moved runtimes and re-checks connections whose runtime came back. */
  async function poll({ initial = false } = {}) {
    polling ??= (async () => {
      try {
        const previous = targetsCache;
        targetsCache = await listMirageTargets({
          directories: await folders(),
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        });
        if (initial) return;
        for (const connection of await store.list()) {
          if (connection.kind !== 'mirage' || !connection.mirage?.adminUrl) continue;
          await locked(connection.id, () => follow(connection.id, previous)).catch((error) => {
            if (error.code !== 'connection_not_found')
              setHealth(connection.id, { state: 'error', code: error.code, message: error.message });
          });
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

  async function connectMirage({ adminUrl, name, color, auth, environment, ...selection }) {
    const target = (await targets()).find((item) => item.adminUrl === adminUrl);
    if (['site', 'stateFile', 'pid'].some((key) => Object.hasOwn(selection, key) && selection[key] !== target?.[key]))
      throw prismError(
        'The selected Mirage runtime changed. Refresh the list and choose it again.',
        'mirage_state_changed',
        409,
      );
    if (target?.connectionId) return store.get(target.connectionId);
    if (!target) {
      const current = (await store.list()).find((item) => item.mirage?.adminUrl === adminUrl);
      if (current) return prepare(current);
    }
    const dataverse = target ? target.dataverse : await mirageDataverse(adminUrl);
    if (!dataverse)
      throw prismError(
        'This Mirage runtime does not serve the Dataverse API. Enable dataverse in its settings and restart it.',
        'mirage_dataverse_disabled',
        409,
      );
    const stateFile = target?.stateFile ?? null;
    const definition = {
      name: name || uniqueName(await store.list(), `Mirage · ${target?.site ?? dataverse.uniqueName ?? 'local'}`),
      kind: 'mirage',
      environment: environment ?? 'local',
      url: dataverse.origin,
      color: color ?? null,
      mirage: {
        adminUrl,
        site: target?.site ?? null,
        stateFile,
        projectFolder: target?.projectFolder ?? null,
        uniqueName: dataverse.uniqueName,
      },
    };
    if (dataverse.trustedAuthority || auth) {
      if (!dataverse.trustedAuthority || !matchesMirageAuthority(dataverse, auth)) throw sharedRegistrationRequired();
      return create({ ...definition, auth });
    }
    const registered = await registerMirageApplication(adminUrl, { stateFile });
    let connection;
    try {
      signal.throwIfAborted();
      connection = await store.create({
        ...definition,
        auth: { type: 'mirage-application', tenantId: dataverse.tenantId, clientId: registered.appId },
      });
      vault.set(connection.id, { ...registered, adminUrl, stateFile });
      return await prepare(connection);
    } catch (error) {
      if (connection) {
        vault.delete(connection.id);
        health.delete(connection.id);
        await store.remove(connection.id);
      }
      await undoMirageRegistration(adminUrl, registered.appId, stateFile);
      throw error;
    }
  }

  /** Stores a new connection and gives it a Refract profile; a definition Refract refuses is not kept. */
  async function create(input) {
    const created = await store.create(input);
    try {
      return await prepare(created);
    } catch (error) {
      await retire(created.id);
      await store.remove(created.id).catch(() => {});
      health.delete(created.id);
      throw error;
    }
  }

  async function validateMirageEdit(changed, previous) {
    if (!changed.mirage?.adminUrl) return;
    const { dataverse } = await currentRuntime(changed);
    if (!dataverse) {
      if (changed.auth.authority || previous.auth.authority)
        throw prismError(
          'Start the linked Mirage runtime to verify its sign-in authority.',
          'mirage_state_changed',
          409,
        );
      return;
    }
    if (!matchesMirageAuthority(dataverse, changed.auth)) throw sharedRegistrationRequired();
  }

  async function saveEdit(id, patch) {
    let original, binding;
    const bind = async (changed, previous) => {
      await validateMirageEdit(changed, previous);
      original = previous;
      const replace =
        changed.url !== previous.url ||
        changed.environment !== previous.environment ||
        JSON.stringify(changed.auth) !== JSON.stringify(previous.auth) ||
        JSON.stringify(changed.mirage) !== JSON.stringify(previous.mirage);
      binding = await syncProfile(changed, replace);
      return binding;
    };
    const publish = async () => {
      const old = original.refract?.connectionId;
      if (old && old !== binding) await removeProfile(old);
    };
    try {
      const updated = await store.update(id, patch, bind, publish);
      return { updated, replaced: binding !== original.refract?.connectionId };
    } catch (error) {
      if (binding) {
        // A failed local write may have staged a replacement or renamed the original in place.
        const undo =
          binding === original.refract?.connectionId
            ? client.connections.update(binding, refractProfile(original, { brokerOrigin }))
            : client.connections.remove(binding);
        await undo.catch((failure) => log(`Could not restore the Refract profile: ${failure.message}`));
      }
      throw error;
    }
  }

  /** Changes a connection; Refract refusing the change puts the previous definition back. */
  function update(id, patch) {
    return locked(id, async () => {
      // Never let an old tool, or a stale picker, follow a profile into a different environment or identity.
      // Publish the edited definition and its new binding in the same store write, after Refract accepts the change.
      const { updated, replaced } = await saveEdit(id, patch);
      if (!replaced) return updated;
      health.delete(id);
      await retire(id);
      if (updated.mirage?.adminUrl) {
        // The edit has committed. A subsequent restart or issuer change affects readiness, not whether it was saved.
        return prepareNow(updated).catch((error) => {
          setHealth(id, { state: 'error', ...explainFailure(error, updated) });
          return store.get(id);
        });
      }
      if (INTERACTIVE.has(updated.auth.type))
        setHealth(id, { state: 'signin', message: 'Sign in to use this connection.' });
      else await checkNow(updated);
      return updated;
    });
  }

  function remove(id) {
    return locked(id, () => removeNow(id));
  }

  async function removeNow(id) {
    const removed = await store.remove(id, async (current) => {
      if (current.refract?.connectionId) await removeProfile(current.refract.connectionId);
    });
    await retire(id);
    health.delete(id);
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
          ? {
              running:
                health.get(connection.id)?.state !== 'offline' &&
                (Boolean(targetFor(connection)) || health.get(connection.id)?.state === 'ready'),
              adminUrl: connection.mirage.adminUrl,
            }
          : null,
    };
  }

  async function start() {
    await poll({ initial: true }).catch((error) => log(`Mirage discovery failed: ${error.message}`));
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
    stop: async () => {
      clearInterval(timer);
      shutdown.abort(prismError('Prism is stopping.', 'prism_stopping', 503));
      await Promise.allSettled([polling, ...locks.values()]);
    },
    folders,
    fixedFolders,
    addFolder: (folder) => locked('folders', () => addFolder(folder)),
    removeFolder: (folder) => locked('folders', () => removeFolder(folder)),
    targets,
    connectMirage: (input) => locked('connect', () => connectMirage(input)),
    reconnect: (id) => locked(id, async () => prepareNow(await store.get(id), { reconnect: true })),
    create,
    update,
    prepare,
    check: ({ id }) => locked(id, async () => checkNow(await store.get(id))),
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
