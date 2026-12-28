import { prismError, readJson, writeJson } from './state.mjs';

const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;
const WARNING = "The original plugin runs with the current user's operating system permissions.";

const invalid = (message) => prismError(message, 'invalid_params', 400);
function guid(value, name) {
  if (typeof value !== 'string' || !GUID.test(value)) throw invalid(`${name} must be a UUID.`);
  return value;
}
function name(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) throw invalid(`${label} is required.`);
  return value.trim();
}
const optionalGuid = (value, label) => (value == null ? null : guid(value, label));
function integer(value, label) {
  if (!Number.isInteger(value) || value < -2_147_483_648 || value > 2_147_483_647)
    throw invalid(`${label} must be a 32-bit integer.`);
  return value;
}
const identityKey = ({ packageId, version, sha256 }) =>
  `${String(packageId).toLowerCase()}|${String(version).toLowerCase()}|${String(sha256).toUpperCase()}`;
const sessionIdentity = ({ packageId, version, packageSha256 }) => ({ packageId, version, sha256: packageSha256 });
const pin = ({ packageId, version, sha256 }) => ({
  expectedPackageId: packageId,
  expectedVersion: version,
  expectedSha256: sha256,
});

/**
 * Package approvals persisted for this Prism state folder. An approval names the exact package id, version and
 * SHA-256, so an update or a different download needs a new one, as PPTB's native worker consent does.
 */
export class ApprovalStore {
  constructor(file) {
    this.file = file;
  }
  async list() {
    const document = await readJson(this.file, { schemaVersion: 1, approvals: [] });
    return Array.isArray(document?.approvals) ? document.approvals : [];
  }
  async has(identity) {
    return (await this.list()).some((item) => identityKey(item) === identityKey(identity));
  }
  change(operation) {
    const next = Promise.resolve(this.queue).then(async () => {
      const approvals = await this.list();
      const result = operation(approvals);
      await writeJson(this.file, { schemaVersion: 1, approvals });
      return result;
    });
    this.queue = next.catch(() => {});
    return next;
  }
  approve(identity) {
    return this.change((approvals) => {
      if (!approvals.some((item) => identityKey(item) === identityKey(identity)))
        approvals.push({ ...identity, approvedAt: new Date().toISOString() });
    });
  }
  revoke(identity) {
    return this.change((approvals) => {
      const index = approvals.findIndex((item) => identityKey(item) === identityKey(identity));
      if (index !== -1) approvals.splice(index, 1);
      return index !== -1;
    });
  }
}

async function installed(client, packageId) {
  const match = (await client.plugins.list()).find((item) => item.packageId.toLowerCase() === packageId.toLowerCase());
  if (!match) throw prismError(`${packageId} is not installed.`, 'package_not_installed', 404);
  return match;
}

function identityOf(params) {
  const packageId = name(params.packageId, 'packageId');
  const version = name(params.version, 'version');
  const sha256 = typeof params.sha256 === 'string' ? params.sha256.trim() : params.sha256;
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw invalid('sha256 must be a SHA-256 hex digest.');
  return { packageId, version, sha256 };
}

async function requireIdentity(client, params) {
  const identity = identityOf(params);
  const current = await installed(client, identity.packageId);
  if (identityKey(current) !== identityKey(identity))
    throw prismError(
      'Approve the current plugin ID, version and SHA-256 before running it.',
      'native_execution_consent_required',
      409,
    );
  return current;
}

async function legacyConnectionId(client, connectionName) {
  if (!connectionName) return null;
  const profiles = (await client.connections.list()).filter((item) => item.name === connectionName);
  if (profiles.length !== 1)
    throw prismError('The launch does not name one connection.', 'legacy_connection_unresolved', 409);
  return profiles[0].id;
}

// Mirror ResolveLegacyLaunch so the user can confirm the actual destination before activating a tool.
async function legacyTarget(client, args) {
  if (!Array.isArray(args) || args.some((item) => typeof item !== 'string')) throw invalid('Supply launch arguments.');
  const request = await client.legacy.parse({ arguments: args });
  const id = typeof request?.pluginId === 'string' ? request.pluginId.toLowerCase() : null;
  const name = request?.pluginName;
  const unresolved = () =>
    prismError('The launch does not name exactly one installed tool.', 'legacy_target_unresolved', 409);
  if ((!id && !name) || request.isMalformed || request.overridePath != null) throw unresolved();
  const matches = [];
  for (const item of await client.plugins.list())
    for (const factory of await client.plugins.factories(item.packageId))
      if (id ? String(factory.id ?? '').toLowerCase() === id : factory.name === name) matches.push(item);
  if (matches.length !== 1) throw unresolved();
  const connectionId = await legacyConnectionId(client, request.connectionName);
  const { packageId, version, sha256 } = matches[0];
  return { packageId, version, sha256, connectionId };
}

async function forceClose(client, id, revisions) {
  try {
    await client.sessions.close(id);
  } catch (error) {
    if (error.code !== 'session_not_found') throw error;
  }
  revisions.delete(id.toLowerCase());
}

const sessionId = (params) => guid(params.sessionId, 'sessionId');

/**
 * The worker operations Prism implements over Refract's HTTP API. The browser discovers the available methods
 * in Prism's status response. File downloads and interactive sign-in use dedicated HTTP routes.
 */
export function refractMethods({ client, approvals }) {
  const controlId = (params) => name(params.controlId, 'controlId');
  const consentRequired = (message, details = null) =>
    prismError(message, 'native_execution_consent_required', 409, details);
  // An open may be blocked on a dialog before the session becomes visible. Track it from the approval check
  // onwards so revoking this identity also cancels that work. Refract pins the selected package before activation.
  const openings = new Set();
  const revisions = new Map();
  async function approvedSession(identity, open) {
    const key = identityKey(identity);
    const controller = new AbortController();
    const pending = { key, controller };
    openings.add(pending);
    const revoked = () =>
      prismError('Approval was revoked while the original tool was opening.', 'native_execution_consent_revoked', 409);
    try {
      if (!(await approvals.has(identity)))
        throw consentRequired(`Approve ${identity.packageId} ${identity.version} before running it.`, {
          packageId: identity.packageId,
          version: identity.version,
          sha256: identity.sha256,
        });
      if (controller.signal.aborted) throw revoked();
      const snapshot = await open({ signal: controller.signal }).catch((error) => {
        throw controller.signal.aborted ? revoked() : error;
      });
      const session = snapshot?.session;
      if (!session?.id) throw prismError('Refract did not return a session.', 'refract_transport_error', 502);
      try {
        if (
          identityKey(sessionIdentity(session)) !== key ||
          !(await approvals.has(identity)) ||
          controller.signal.aborted
        )
          throw revoked();
      } catch (error) {
        await forceClose(client, session.id, revisions);
        throw error;
      }
      return snapshot;
    } finally {
      openings.delete(pending);
    }
  }
  const methods = {
    'refract/status': () => client.status(),
    'refract/store/list': ({ query, repository, refresh } = {}) => client.store.list({ query, repository, refresh }),
    'refract/store/categories': ({ repository, refresh } = {}) => client.store.categories({ repository, refresh }),
    'refract/store/versions': (params) =>
      client.store.versions(name(params.packageId, 'packageId'), {
        repository: params.repository,
        includePrerelease: params.includePrerelease === true,
        refresh: params.refresh === true,
      }),
    'refract/plugins/list': async () => {
      const [packages, approved] = await Promise.all([client.plugins.list(), approvals.list()]);
      const keys = new Set(approved.map(identityKey));
      return packages.map((item) => ({
        packageId: item.packageId,
        version: item.version,
        sha256: item.sha256,
        repositoryName: item.repositoryName ?? null,
        sourceKind: item.sourceKind ?? null,
        requiresLicenseAcceptance: item.requiresLicenseAcceptance === true,
        licenseUrl: item.licenseUrl ?? null,
        approved: keys.has(identityKey(item)),
      }));
    },
    'refract/plugins/install': (params) =>
      client.plugins.install({
        packageId: name(params.packageId, 'packageId'),
        version: params.version ?? null,
        acceptLicense: params.acceptLicense === true,
        repository: params.repository ?? null,
      }),
    'refract/plugins/update': (params) =>
      client.plugins.update(name(params.packageId, 'packageId'), {
        version: params.version ?? null,
        acceptLicense: params.acceptLicense === true,
        repository: params.repository ?? null,
      }),
    'refract/plugins/inspect': async (params) => {
      const item = await installed(client, name(params.packageId, 'packageId'));
      const factories = await client.plugins.factories(item.packageId);
      return {
        packageId: item.packageId,
        version: item.version,
        sha256: item.sha256,
        repositoryName: item.repositoryName ?? null,
        sourceKind: item.sourceKind ?? null,
        factories: factories.map(({ name: label, typeName, id }) => ({ name: label, typeName, id })),
        approved: await approvals.has(item),
        warning: WARNING,
      };
    },
    'refract/plugins/approve': async (params) => {
      if (params.confirmed !== true)
        throw prismError('Confirm the package identity before running it.', 'native_execution_consent_required', 409);
      const item = await requireIdentity(client, params);
      const identity = { packageId: item.packageId, version: item.version, sha256: item.sha256 };
      await approvals.approve(identity);
      return { ...identity, approved: true };
    },
    'refract/plugins/revoke': async (params) => {
      const identity = identityOf(params);
      await approvals.revoke(identity);
      for (const { key, controller } of openings) if (key === identityKey(identity)) controller.abort();
      const closing = (await client.sessions.list()).filter(
        (item) => identityKey(sessionIdentity(item)) === identityKey(identity) && item.status !== 'stopped',
      );
      await Promise.all(closing.map((item) => forceClose(client, item.id, revisions)));
      return { revoked: true, closed: closing.map((item) => item.id) };
    },
    'refract/connections/list': async () =>
      (await client.connections.list()).map(({ id, name: label, organizationUrl, browser }) => ({
        id,
        name: label,
        organizationUrl,
        browser: browser ?? null,
      })),
    'refract/connections/test': (params) => client.connections.test(guid(params.connectionId, 'connectionId')),
    'refract/sessions/open': async (params) => {
      const item = await requireIdentity(client, params);
      return approvedSession(item, (options) =>
        client.sessions.open(
          {
            packageId: item.packageId,
            ...pin(item),
            factory: params.factory ?? null,
            connectionId: optionalGuid(params.connectionId, 'connectionId'),
            sessionId: optionalGuid(params.sessionId, 'sessionId'),
          },
          options,
        ),
      );
    },
    'refract/sessions/list': () => client.sessions.list(),
    'refract/sessions/state': (params) => client.sessions.state(sessionId(params)),
    'refract/sessions/load': (params) => client.sessions.load(sessionId(params)),
    'refract/sessions/rebind': (params) =>
      client.sessions.rebind(sessionId(params), {
        connectionId: guid(params.connectionId, 'connectionId'),
        additional: params.additional === true,
      }),
    'refract/sessions/event': (params) => {
      const action = params.action ?? {};
      return client.sessions.event(sessionId(params), {
        controlId: name(action.controlId, 'action.controlId'),
        event: name(action.event, 'action.event'),
        value: action.value ?? null,
        waitForOperations: action.waitForOperations !== false,
      });
    },
    'refract/sessions/message': (params) => client.sessions.message(sessionId(params), params.message ?? {}),
    'refract/sessions/rows': (params) =>
      client.sessions.rows(sessionId(params), controlId(params), {
        offset: integer(params.offset ?? 0, 'offset'),
        limit: integer(params.limit ?? 100, 'limit'),
      }),
    // A tool that is still opening has no session yet; its first dialogs are polled from the start.
    'refract/sessions/dialog': (params) =>
      client.sessions.dialog(sessionId(params)).catch((error) => {
        if (error.code === 'session_not_found') return { dialog: null };
        throw error;
      }),
    'refract/sessions/answer': (params) =>
      client.sessions.answer(sessionId(params), guid(params.dialogId, 'dialogId'), params.answer ?? {}),
    'refract/sessions/close': (params) => client.sessions.close(sessionId(params)),
    'refract/sessions/requestClose': (params) =>
      client.sessions.requestClose(sessionId(params), params.silent == null ? {} : { silent: params.silent === true }),
    // A duplicate runs the source session's package, so that exact package must still be approved.
    'refract/sessions/duplicate': async (params) => {
      const id = sessionId(params);
      const source = (await client.sessions.list()).find((item) => item.id === id);
      if (!source) throw prismError('Session was not found.', 'session_not_found', 404);
      return approvedSession(sessionIdentity(source), (options) =>
        client.sessions.duplicate(
          source.id,
          {
            connectionId: optionalGuid(params.connectionId, 'connectionId'),
            sessionId: optionalGuid(params.newSessionId, 'newSessionId'),
          },
          options,
        ),
      );
    },
    'refract/sessions/paint': (params) => client.sessions.paint(sessionId(params), controlId(params)),
    'refract/sessions/gridImage': (params) =>
      client.sessions.gridImage(sessionId(params), controlId(params), {
        column: integer(params.column, 'column'),
        row: integer(params.row, 'row'),
      }),
    'refract/sessions/listPaint': (params) =>
      client.sessions.listPaint(sessionId(params), controlId(params), {
        column: params.column == null ? null : integer(params.column, 'column'),
        row: params.row == null ? null : integer(params.row, 'row'),
      }),
    'refract/sessions/embeddedBrowser': (params) => {
      if (!Number.isSafeInteger(params.revision) || params.revision < 0)
        throw invalid('revision must be a nonnegative integer.');
      return client.sessions.embeddedBrowser(sessionId(params), controlId(params), params.revision);
    },
    'refract/sessions/files': (params) => client.sessions.files(sessionId(params)),
    'refract/sessions/clipboard': (params) => client.sessions.clipboard(sessionId(params)),
    'refract/sessions/clipboardWrite': (params) => {
      if (params.text !== null && typeof params.text !== 'string') throw invalid('text must be a string or null.');
      return client.sessions.clipboardWrite(sessionId(params), params.text);
    },
    // An original tool can ask to launch another tool. Refract resolves the target among installed packages; Prism
    // first resolves it the same way and requires consent to that package, as the worker does.
    'refract/legacy/inspect': async (params) => {
      const target = await legacyTarget(client, params.arguments);
      return { ...target, approved: await approvals.has(target) };
    },
    'refract/legacy/launch': async (params) => {
      const target = await legacyTarget(client, params.arguments);
      if (params.packageId != null && identityKey(identityOf(params)) !== identityKey(target))
        throw consentRequired('The original tool changed. Review it again before launching.');
      if ((params.connectionId ?? null) !== target.connectionId)
        throw prismError(
          'The target connection changed. Review it again before launching.',
          'legacy_connection_changed',
          409,
        );
      return approvedSession(target, (options) =>
        client.legacy.launch(
          {
            ...pin(target),
            // Refract resolves profile names again at activation. Pin the ID, including an unconnected launch.
            expectedConnectionId: target.connectionId,
            arguments: params.arguments,
            sessionId: optionalGuid(params.sessionId, 'sessionId'),
          },
          options,
        ),
      );
    },
  };

  return guardSessionBindings(methods, revisions);
}

// Two browser pages can restore the same worker. Keep the revision each page actually saw,
// and exclude rebinding while a user action on the previous connection is still in flight.
function guardSessionBindings(methods, revisions) {
  const switching = new Map();
  const active = new Map();
  const mutations = new Set(['load', 'event', 'message', 'duplicate', 'requestClose', 'clipboardWrite', 'answer']);
  const busy = () => prismError('The tool is busy. Wait for the current action to finish.', 'session_busy', 409);
  async function rebind(id, revision, run, params) {
    if (active.has(id)) throw busy();
    switching.set(id, params.viewerId);
    // Reserve revision zero too. Closing a worker during the switch removes this
    // entry, so its late response cannot recreate a binding for a dead worker.
    revisions.set(id, revision);
    try {
      const result = await run(params);
      if (revisions.has(id)) revisions.set(id, revision + 1);
      return { ...result, session: { ...result.session, bindingRevision: revision + 1 } };
    } catch (error) {
      // Refract can switch the worker before saving the selection or sending its response.
      // Do not assume that a failed response means the previous binding is still active.
      if (['invalid_params', 'session_not_found', 'connection_not_found'].includes(error.code)) throw error;
      if (revisions.has(id)) revisions.set(id, revision + 1);
      throw prismError(
        `${error.message} Reload Prism to verify this tool's connection.`,
        'session_binding_changed',
        409,
      );
    } finally {
      if (revisions.get(id) === 0) revisions.delete(id);
      switching.delete(id);
    }
  }
  async function dispatch(id, operation, run, params) {
    const mutating = mutations.has(operation);
    if (mutating) active.set(id, (active.get(id) ?? 0) + 1);
    try {
      const result = await run(params);
      if (result?.closed || result?.session?.status === 'closed') revisions.delete(id);
      return result;
    } finally {
      if (mutating) {
        const count = active.get(id) - 1;
        if (count) active.set(id, count);
        else active.delete(id);
      }
    }
  }
  const list = methods['refract/sessions/list'];
  methods['refract/sessions/list'] = async () => {
    // Take the revision before reading Refract. An overlapping rebind must never give
    // a page the previous connection label paired with the newer revision.
    const before = new Map(revisions);
    return (await list()).map((session) => ({
      ...session,
      bindingRevision: before.get(session.id.toLowerCase()) ?? 0,
    }));
  };
  for (const [method, run] of Object.entries(methods)) {
    if (!method.startsWith('refract/sessions/')) continue;
    const operation = method.slice('refract/sessions/'.length);
    // Export metadata remains available after the worker and its binding revision are gone.
    if (operation === 'list' || operation === 'open' || operation === 'files') continue;
    methods[method] = async (params) => {
      const id = sessionId(params).toLowerCase();
      const revision = revisions.get(id) ?? 0;
      if ((params.bindingRevision ?? 0) !== revision)
        throw prismError(
          'This tool changed connections on another page. Reload Prism to continue.',
          'session_binding_changed',
          409,
        );
      // Reloading loses the page that initiated the switch. A current viewer can still
      // force-close the blocked worker, but cannot approve a dialog for another viewer.
      if (
        operation !== 'close' &&
        switching.has(id) &&
        (switching.get(id) !== params.viewerId || !['dialog', 'answer'].includes(operation))
      )
        throw busy();
      if (operation === 'rebind') return rebind(id, revision, run, params);
      return dispatch(id, operation, run, params);
    };
  }
  return methods;
}
