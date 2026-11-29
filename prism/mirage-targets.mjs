import path from 'node:path';
import { prismError } from './state.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const loopback = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) ? url : null;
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

// Mirage's administration listener issues a CSRF token to a client without Origin (`requestShutdown` in
// lense/commands/mirage.mjs uses the same exchange).
async function csrfToken(adminUrl, signal) {
  const state = await adminJson(adminUrl, 'state?summary=1', { signal });
  if (typeof state?.csrf !== 'string' || !state.csrf)
    throw prismError('Mirage administration did not issue a CSRF token.', 'mirage_admin_refused', 502);
  return state.csrf;
}

/** The Dataverse API a Mirage administration origin reports, or null when the runtime does not serve it. */
export async function mirageDataverse(adminUrl, { signal } = {}) {
  if (!loopback(adminUrl))
    throw prismError('Mirage administration must be on a loopback origin.', 'invalid_connection', 400);
  // The state summary carries the same Dataverse status as GET api/dataverse without spending its once-shown
  // managed identity header, which belongs to the person reading the administration page.
  const state = await adminJson(adminUrl, 'state?summary=1', { signal });
  const value = state?.dataverse ?? null;
  if (!value?.enabled || !loopback(value.origin)) return null;
  return {
    origin: new URL(value.origin).origin,
    tenantId: value.tenantId,
    organizationId: value.organizationId ?? null,
    uniqueName: value.uniqueName ?? null,
    version: value.version ?? null,
  };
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
      if (!session.adminUrl || !loopback(session.adminUrl) || seen.has(session.adminUrl)) continue;
      seen.add(session.adminUrl);
      const dataverse = await mirageDataverse(session.adminUrl, { signal }).catch(() => null);
      targets.push({
        key: session.adminUrl,
        pid: session.pid,
        site: session.id ?? null,
        runtime: session.runtime ?? null,
        url: session.url ?? null,
        adminUrl: session.adminUrl,
        stateFile: session.stateFile ?? null,
        project: session.project ?? null,
        dataverse,
      });
    }
  }
  return targets;
}

/** Registers a confidential application in a running Mirage organization; returns its id and one-time secret. */
export async function registerMirageApplication(adminUrl, { displayName = 'Paqvilo Prism', roles, signal } = {}) {
  const csrf = await csrfToken(adminUrl, signal);
  const created = await adminJson(adminUrl, 'dataverse/applications', {
    method: 'POST',
    csrf,
    signal,
    body: { displayName, roles: roles ?? ['System Administrator'] },
  });
  // The creation answer carries the secret but not its id; an unchanged edit returns the registration with the id,
  // so Prism can delete this secret when it stops.
  const registration = await adminJson(adminUrl, `dataverse/applications/${encodeURIComponent(created.appId)}`, {
    method: 'PATCH',
    csrf,
    signal,
    body: { displayName },
  }).catch(() => null);
  const secrets = registration?.secrets ?? [];
  return { appId: created.appId, secret: created.secret, secretId: secrets.length === 1 ? secrets[0].id : null };
}

/** Adds a secret to an existing Mirage application, for a Prism run that lost the previous one. */
export async function issueMirageSecret(adminUrl, appId, { signal } = {}) {
  const csrf = await csrfToken(adminUrl, signal);
  const issued = await adminJson(adminUrl, `dataverse/applications/${encodeURIComponent(appId)}/secrets`, {
    method: 'POST',
    csrf,
    signal,
    body: {},
  });
  return { appId, secret: issued.secret, secretId: issued.id };
}

/** Deletes a secret Prism issued; a runtime that is gone or already forgot it is not an error. */
export async function revokeMirageSecret(adminUrl, appId, secretId, { signal } = {}) {
  if (!secretId) return false;
  try {
    const csrf = await csrfToken(adminUrl, signal);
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
