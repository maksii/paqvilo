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
const integer = (value, fallback) => (Number.isInteger(value) ? value : fallback);
const identityKey = ({ packageId, version, sha256 }) =>
  `${String(packageId).toLowerCase()}|${String(version).toLowerCase()}|${String(sha256).toUpperCase()}`;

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

async function requireIdentity(client, params) {
  const packageId = name(params.packageId, 'packageId');
  const version = name(params.version, 'version');
  const sha256 = typeof params.sha256 === 'string' ? params.sha256.trim() : params.sha256;
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw invalid('sha256 must be a SHA-256 hex digest.');
  const current = await installed(client, packageId);
  if (identityKey(current) !== identityKey({ packageId, version, sha256 }))
    throw prismError(
      'Approve the current plugin ID, version and SHA-256 before running it.',
      'native_execution_consent_required',
      409,
    );
  return current;
}

// The one installed package whose factory a parsed launch request names (Refract's ResolveLegacyLaunch rule), or null
// when none or several match; Refract then refuses the launch itself.
async function legacyTarget(client, request) {
  const id = typeof request?.pluginId === 'string' ? request.pluginId.toLowerCase() : null;
  const name = request?.pluginName;
  if (!id && !name) return null;
  const matches = [];
  for (const item of await client.plugins.list())
    for (const factory of await client.plugins.factories(item.packageId))
      if (id ? String(factory.id ?? '').toLowerCase() === id : factory.name === name) matches.push(item);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Refract's worker methods (`refract/...`, see Refract docs/pptb-integration.md) implemented over its HTTP API, plus
 * the session methods the renderer needs that the worker does not offer yet. Tool views call these names in Prism
 * and in PPTB alike, so they never depend on which protocol the host uses.
 */
export function refractMethods({ client, approvals }) {
  const sessionId = (params) => guid(params.sessionId, 'sessionId');
  const controlId = (params) => name(params.controlId, 'controlId');
  const consentRequired = (message, details = null) =>
    prismError(message, 'native_execution_consent_required', 409, details);
  // Every new session is checked against the package it actually runs once it is open: an approval revoked while the
  // open was in flight, or a package replaced between the check and the open, closes it again.
  async function approvedSession(opening) {
    const snapshot = await opening;
    const session = snapshot?.session;
    if (session && !(await approvals.has({ ...session, sha256: session.packageSha256 }))) {
      await client.sessions.close(session.id).catch(() => null);
      throw prismError(
        'Approval was revoked while the original tool was opening.',
        'native_execution_consent_revoked',
        409,
      );
    }
    return snapshot;
  }
  return {
    'refract/status': () => client.status(),
    'refract/store/list': ({ query, repository, refresh } = {}) => client.store.list({ query, repository, refresh }),
    'refract/store/categories': ({ repository, refresh } = {}) => client.store.categories({ repository, refresh }),
    'refract/store/versions': (params) =>
      client.store.versions(name(params.packageId, 'packageId'), {
        repository: params.repository,
        includePrerelease: params.includePrerelease === true,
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
      const identity = {
        packageId: name(params.packageId, 'packageId'),
        version: name(params.version, 'version'),
        sha256: String(params.sha256 ?? '').trim(),
      };
      await approvals.revoke(identity);
      const closing = (await client.sessions.list()).filter(
        (item) =>
          identityKey({ ...item, sha256: item.packageSha256 }) === identityKey(identity) && item.status !== 'stopped',
      );
      await Promise.all(closing.map((item) => client.sessions.close(item.id).catch(() => null)));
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
      if (!(await approvals.has(item)))
        throw consentRequired('Approve the current plugin ID, version and SHA-256 before running it.');
      return approvedSession(
        client.sessions.open({
          packageId: item.packageId,
          factory: params.factory ?? null,
          connectionId: optionalGuid(params.connectionId, 'connectionId'),
          sessionId: optionalGuid(params.sessionId, 'sessionId'),
        }),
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
        offset: integer(params.offset, 0),
        limit: integer(params.limit, 100),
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
    // Session methods the renderer needs beyond the current worker surface.
    // A duplicate runs the source session's package, so that exact package must still be approved.
    'refract/sessions/duplicate': async (params) => {
      const source = (await client.sessions.list()).find((item) => item.id === sessionId(params));
      if (!source) throw prismError('Session was not found.', 'session_not_found', 404);
      if (!(await approvals.has({ ...source, sha256: source.packageSha256 })))
        throw consentRequired('Approve the tool’s package again before duplicating it.');
      return approvedSession(
        client.sessions.duplicate(source.id, {
          connectionId: optionalGuid(params.connectionId, 'connectionId'),
          sessionId: optionalGuid(params.newSessionId, 'newSessionId'),
        }),
      );
    },
    'refract/sessions/paint': (params) => client.sessions.paint(sessionId(params), controlId(params)),
    'refract/sessions/gridImage': (params) =>
      client.sessions.gridImage(sessionId(params), controlId(params), {
        column: integer(params.column, 0),
        row: integer(params.row, 0),
      }),
    'refract/sessions/listPaint': (params) =>
      client.sessions.listPaint(sessionId(params), controlId(params), {
        column: Number.isInteger(params.column) ? params.column : null,
        row: Number.isInteger(params.row) ? params.row : null,
      }),
    'refract/sessions/embeddedBrowser': (params) =>
      client.sessions.embeddedBrowser(sessionId(params), controlId(params), integer(params.revision, 0)),
    'refract/sessions/files': (params) => client.sessions.files(sessionId(params)),
    'refract/sessions/clipboard': (params) => client.sessions.clipboard(sessionId(params)),
    'refract/sessions/clipboardWrite': (params) =>
      client.sessions.clipboardWrite(sessionId(params), typeof params.text === 'string' ? params.text : ''),
    // An original tool can ask to launch another tool. Refract resolves the target among installed packages; Prism
    // first resolves it the same way and requires consent to that package, as the worker does.
    'refract/legacy/launch': async (params) => {
      const launch = {
        arguments: Array.isArray(params.arguments) ? params.arguments.filter((item) => typeof item === 'string') : [],
        sessionId: optionalGuid(params.sessionId, 'sessionId'),
      };
      const target = await legacyTarget(client, await client.legacy.parse({ arguments: launch.arguments }));
      // Fail closed: a launch Prism cannot resolve to exactly one installed package is not passed on.
      if (!target)
        throw prismError('The launch does not name exactly one installed tool.', 'legacy_target_unresolved', 409);
      if (!(await approvals.has(target)))
        throw consentRequired(`Approve ${target.packageId} ${target.version} before another tool launches it.`, {
          packageId: target.packageId,
          version: target.version,
          sha256: target.sha256,
        });
      return approvedSession(client.legacy.launch(launch));
    },
  };
}
