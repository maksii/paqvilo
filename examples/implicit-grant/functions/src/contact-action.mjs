import { randomUUID } from 'node:crypto';
import { ConfigurationError, configuration, portalOrigin, verificationConfiguration } from './config.mjs';
import { DependencyError, dataversePermissions, portalVerifier, readText } from './services.mjs';

const ACTION = 'open-guide';
const ACTION_BUDGET_MS = 14_000;
const GUIDES = {
  'en-US': {
    title: 'Secure access guide',
    text: 'Your contact is active and has permission to open this guide.',
  },
  'de-DE': {
    title: 'Leitfaden für den sicheren Zugriff',
    text: 'Ihr Kontakt ist aktiv und darf diesen Leitfaden öffnen.',
  },
};

async function actionRequest(request, expectedAction) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return null;
  try {
    const body = JSON.parse(await readText(request.body, 4096));
    if (body?.action === expectedAction && typeof body?.nonce === 'string' && /^[\w-]{20}$/.test(body.nonce)) {
      const locale = typeof body.locale === 'string' && Object.hasOwn(GUIDES, body.locale) ? body.locale : 'en-US';
      return { nonce: body.nonce, locale };
    }
  } catch {
    // An unreadable or oversized request is invalid.
  }
  return null;
}

function corsResponse(request, acceptedOrigin, headers, reply) {
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== acceptedOrigin) return reply(403, 'origin_denied');
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  if (request.method !== 'OPTIONS') return null;
  if (!origin || request.headers.get('access-control-request-method') !== 'POST') {
    return reply(400, 'invalid_request');
  }
  headers['Access-Control-Allow-Methods'] = 'POST';
  headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
  return { status: 204, headers };
}

function failureResponse(error, headers, reply) {
  if (error instanceof ConfigurationError) {
    return reply(503, 'configuration_error', undefined, { setting: error.setting });
  }
  if (error instanceof DependencyError) {
    if (error.details.retryAfter) headers['Retry-After'] = error.details.retryAfter;
    return reply(502, 'dependency_unavailable', undefined, {
      service: error.service,
      upstreamStatus: error.status,
      failure: error.failure,
      ...error.details,
    });
  }
  return reply(500, 'internal_error');
}

function createPortalHandler(env, fetcher, expectedAction) {
  const verifyOnly = expectedAction === undefined;
  const event = verifyOnly ? 'token_verification' : 'contact_action';
  let services;
  return async (request, context) => {
    const startedAt = performance.now();
    const correlationId = randomUUID();
    const headers = { 'Cache-Control': 'no-store', Vary: 'Origin' };
    const reply = (status, code, body, detail) => {
      headers['X-Correlation-Id'] = correlationId;
      if (headers['Access-Control-Allow-Origin'])
        headers['Access-Control-Expose-Headers'] = 'X-Correlation-Id, Retry-After';
      const durationMs = Math.round(performance.now() - startedAt);
      context.log(JSON.stringify({ event, status, code, correlationId, durationMs, ...detail }));
      return { status, headers, jsonBody: { ...(body === undefined ? { code } : body), correlationId } };
    };
    try {
      const portal = portalOrigin(env);
      const cors = corsResponse(request, portal.origin, headers, reply);
      if (cors) return cors;
      if (request.method !== 'POST') {
        headers.Allow = 'POST, OPTIONS';
        return reply(405, 'method_not_allowed');
      }
      const authorization = request.headers.get('authorization');
      const bearer = authorization?.length < 16 * 1024 && /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(authorization);
      if (!bearer) {
        headers['WWW-Authenticate'] = 'Bearer';
        return reply(401, 'invalid_token');
      }
      const action = await actionRequest(request, expectedAction);
      if (!action) return reply(400, 'invalid_request');
      if (!services) {
        const config = verifyOnly ? verificationConfiguration(env, portal) : configuration(env, portal);
        services = {
          verify: portalVerifier(config, fetcher),
          canOpen: verifyOnly ? null : dataversePermissions(config, fetcher),
        };
      }
      const contact = await services.verify(bearer[1], action.nonce);
      if (!contact) {
        headers['WWW-Authenticate'] = 'Bearer error="invalid_token"';
        return reply(401, 'invalid_token');
      }
      if (verifyOnly) return reply(200, 'verified', { verified: true });
      if (!(await services.canOpen(contact, startedAt + ACTION_BUDGET_MS))) {
        return reply(403, 'denied', { action: ACTION, decision: 'denied' });
      }
      headers['Content-Language'] = action.locale;
      return reply(200, 'allowed', { action: ACTION, decision: 'allowed', guide: GUIDES[action.locale] });
    } catch (error) {
      return failureResponse(error, headers, reply);
    }
  };
}

export function createContactAction(env = process.env, fetcher = fetch) {
  return createPortalHandler(env, fetcher, ACTION);
}

// Choose the contract at host startup. The request cannot switch a guide decision into a verification-only response.
export function registerPortalFunctions(app, env = process.env, fetcher = fetch) {
  if (!env.PORTAL_ORIGIN?.trim() || !env.PORTAL_CLIENT_ID?.trim()) return;
  const register = (name, route, handler) =>
    app.http(name, {
      route,
      methods: ['POST', 'OPTIONS'],
      authLevel: 'anonymous',
      handler,
    });
  register('verifyToken', 'verify-token', createPortalHandler(env, fetcher));
  const client =
    env.DATAVERSE_TENANT_ID?.trim() && env.DATAVERSE_CLIENT_ID?.trim() && env.DATAVERSE_CLIENT_SECRET?.trim();
  if (env.DATAVERSE_ORIGIN?.trim() && (env.DATAVERSE_MANAGED_IDENTITY?.trim() || client)) {
    register('contactAction', 'contact-action', createContactAction(env, fetcher));
  }
}
