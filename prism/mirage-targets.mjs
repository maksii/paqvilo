import path from 'node:path';
import { prismError } from './state.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const loopback = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
      ? url
      : null;
  } catch {
    return null;
  }
};

async function adminJson(adminUrl, route, { method = 'GET', body, csrf, signal } = {}) {
  // Discovery files name the administration address; Prism only ever talks to one on this computer.
  const base = loopback(adminUrl);
  const target = base && new URL(`api/${route}`, base);
  if (target?.protocol !== 'http:' || !LOOPBACK_HOSTS.has(target.hostname))
    throw prismError('Mirage administration must be on a loopback address.', 'mirage_admin_not_loopback', 400);
  const response = await fetch(target.href, {
    method,
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(csrf ? { 'x-sim-csrf': csrf } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok)
    throw prismError(
      value?.error?.message ?? value?.message ?? `Mirage administration answered HTTP ${response.status}.`,
      value?.error?.code ?? 'mirage_admin_refused',
      response.status === 404 ? 404 : 502,
    );
  return value;
}

function matchesState(status, expected) {
  if (!expected) return true;
  const actual = status?.stateFile;
  return typeof actual === 'string' && path.isAbsolute(actual) && path.relative(expected, actual) === '';
}

// Mirage's administration listener issues a CSRF token to a client without Origin (`requestShutdown` in
// lense/commands/mirage.mjs uses the same exchange).
async function csrfToken(adminUrl, signal, stateFile) {
  const state = await adminJson(adminUrl, 'status', { signal });
  if (!matchesState(state, stateFile))
    throw prismError('Another Mirage organization is using this address.', 'mirage_state_changed', 409);
  if (typeof state?.csrf !== 'string' || !state.csrf)
    throw prismError('Mirage administration did not issue a CSRF token.', 'mirage_admin_refused', 502);
  return state.csrf;
}

/** The Dataverse API a Mirage administration origin reports, or null when the runtime does not serve it. */
export async function mirageDataverse(adminUrl, { signal, stateFile } = {}) {
  if (!loopback(adminUrl))
    throw prismError('Mirage administration must be on a loopback origin.', 'invalid_connection', 400);
  // Both hosts publish stateFile, csrf and dataverse together on /status. The Power Pages state summary lacks
  // stateFile and /dataverse would spend the once-shown managed identity header intended for the administrator.
  const state = await adminJson(adminUrl, 'status', { signal });
  if (!matchesState(state, stateFile)) return null;
  const value = state?.dataverse ?? null;
  if (!value?.enabled || !loopback(value.origin)) return null;
  return {
    origin: new URL(value.origin).origin,
    tenantId: value.tenantId,
    organizationId: value.organizationId ?? null,
    uniqueName: value.uniqueName ?? null,
    version: value.version ?? null,
    // A linked organization has no local token endpoint. Only suggest issuers on this computer.
    ...(Array.isArray(value.trustedAuthority) && {
      trustedAuthority: value.trustedAuthority.filter((issuer) => loopback(issuer)?.origin === issuer),
    }),
  };
}

/** A linked runtime must still trust the saved issuer. Removing the link also revokes that authority. */
export function matchesMirageAuthority(dataverse, auth) {
  if (!dataverse.trustedAuthority) return !auth?.authority;
  return (
    auth?.type === 'client-secret' &&
    auth.tenantId === dataverse.tenantId &&
    dataverse.trustedAuthority.some((origin) => auth.authority === `${origin}/${dataverse.tenantId}`)
  );
}

/**
 * Running Mirage runtimes discovered from `.paqvilo/simulator` under each folder in `directories`, each with the
 * Dataverse API it serves (null when the runtime has none).
 */
export async function listMirageTargets({ directories = [process.cwd()], signal } = {}) {
  const { discoveries, miragePaths } = await import('../lense/commands/mirage.mjs');
  const targets = [];
  const seen = new Set();
  for (const directory of new Set(directories.map((item) => path.resolve(item)))) {
    const sessions = await discoveries(miragePaths({ stateDir: path.join(directory, '.paqvilo') }), {
      probe: false,
      signal,
    }).catch(() => []);
    for (const session of sessions) {
      if (session.stopping || !session.adminUrl || !loopback(session.adminUrl) || seen.has(session.adminUrl)) continue;
      seen.add(session.adminUrl);
      const stateFile = typeof session.stateFile === 'string' ? session.stateFile : null;
      const dataverse = await mirageDataverse(session.adminUrl, { signal, stateFile }).catch(() => null);
      targets.push({
        key: session.adminUrl,
        pid: session.pid,
        site: session.id ?? null,
        runtime: session.runtime ?? null,
        url: loopback(session.url)?.href ?? null,
        adminUrl: session.adminUrl,
        stateFile,
        projectFolder: directory,
        project: typeof session.project === 'string' ? session.project : null,
        dataverse,
      });
    }
  }
  return targets;
}

/** Registers a confidential application in a running Mirage organization; returns its id and one-time secret. */
export async function registerMirageApplication(
  adminUrl,
  { displayName = 'Paqvilo Prism', roles, signal, stateFile } = {},
) {
  const csrf = await csrfToken(adminUrl, signal, stateFile);
  const created = await adminJson(adminUrl, 'dataverse/applications', {
    method: 'POST',
    csrf,
    signal,
    body: { displayName, roles: roles ?? ['System Administrator'] },
  });
  if (created.secretId) return { appId: created.appId, secret: created.secret, secretId: created.secretId };
  // Older runtimes only return the id on a subsequent edit.
  const registration = await adminJson(adminUrl, `dataverse/applications/${encodeURIComponent(created.appId)}`, {
    method: 'PATCH',
    csrf,
    signal,
    body: { displayName },
  }).catch(() => null);
  const secrets = registration?.secrets ?? [];
  if (secrets.length !== 1 || !secrets[0].id) {
    await undoMirageRegistration(adminUrl, created.appId, stateFile);
    throw prismError('Mirage did not identify the new application secret.', 'mirage_admin_refused', 502);
  }
  return { appId: created.appId, secret: created.secret, secretId: secrets[0].id };
}

/** Roll back only the registration created by a failed connection attempt. */
export async function undoMirageRegistration(adminUrl, appId, stateFile) {
  const csrf = await csrfToken(adminUrl, undefined, stateFile);
  await adminJson(adminUrl, `dataverse/applications/${encodeURIComponent(appId)}`, { method: 'DELETE', csrf });
}

/** Adds a secret to an existing Mirage application, for a Prism run that lost the previous one. */
export async function issueMirageSecret(adminUrl, appId, { signal, stateFile } = {}) {
  const csrf = await csrfToken(adminUrl, signal, stateFile);
  const issued = await adminJson(adminUrl, `dataverse/applications/${encodeURIComponent(appId)}/secrets`, {
    method: 'POST',
    csrf,
    signal,
    body: {},
  });
  return { appId, secret: issued.secret, secretId: issued.id };
}

/** Deletes a secret Prism issued; a runtime that is gone or already forgot it is not an error. */
export async function revokeMirageSecret(adminUrl, appId, secretId, { signal, stateFile } = {}) {
  if (!secretId) return false;
  try {
    const csrf = await csrfToken(adminUrl, signal, stateFile);
    await adminJson(
      adminUrl,
      `dataverse/applications/${encodeURIComponent(appId)}/secrets/${encodeURIComponent(secretId)}`,
      {
        method: 'DELETE',
        csrf,
        signal,
      },
    );
    return true;
  } catch {
    return false;
  }
}
