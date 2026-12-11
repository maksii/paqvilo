import { randomUUID } from 'node:crypto';
import { ConfigurationError, configuration, portalOrigin } from './config.mjs';
import { DependencyError, dataversePermissions, portalVerifier, readText } from './services.mjs';

const ACTION = 'open-guide';
const GUIDE = {
  title: 'Secure access guide',
  text: 'Your contact is active and has permission to open this guide.',
};

async function requestNonce(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return null;
  try {
    const body = JSON.parse(await readText(request.body, 4096));
    if (body?.action === ACTION && typeof body.nonce === 'string' && /^[\w-]{20}$/.test(body.nonce)) {
      return body.nonce;
    }
  } catch {
    // An unreadable or oversized request is invalid.
  }
  return null;
}

export function createContactAction(env = process.env, fetcher = fetch) {
  let services;
  return async (request, context) => {
    const correlationId = randomUUID();
    const headers = { 'Cache-Control': 'no-store', Vary: 'Origin' };
    const reply = (status, code, body = { code }, detail = {}) => {
      context.log(JSON.stringify({ event: 'contact_action', status, code, correlationId, ...detail }));
      return { status, headers, jsonBody: { ...body, correlationId } };
    };
    const origin = request.headers.get('origin');
    try {
      const portal = portalOrigin(env);
      if (origin !== null && origin !== portal.origin) return reply(403, 'origin_denied');
      if (origin) headers['Access-Control-Allow-Origin'] = origin;
      if (request.method === 'OPTIONS') {
        if (!origin || request.headers.get('access-control-request-method') !== 'POST') {
          return reply(400, 'invalid_request');
        }
        headers['Access-Control-Allow-Methods'] = 'POST';
        headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
        return { status: 204, headers };
      }
      if (request.method !== 'POST') {
        headers.Allow = 'POST, OPTIONS';
        return reply(405, 'method_not_allowed');
      }
      if (!services) {
        const config = configuration(env, portal);
        services = { verify: portalVerifier(config, fetcher), canOpen: dataversePermissions(config, fetcher) };
      }
      const authorization = request.headers.get('authorization');
      const bearer = authorization?.length < 16 * 1024 && /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(authorization);
      if (!bearer) {
        headers['WWW-Authenticate'] = 'Bearer';
        return reply(401, 'invalid_token');
      }
      const nonce = await requestNonce(request);
      if (!nonce) return reply(400, 'invalid_request');
      const contact = await services.verify(bearer[1], nonce);
      if (!contact) {
        headers['WWW-Authenticate'] = 'Bearer error="invalid_token"';
        return reply(401, 'invalid_token');
      }
      if (!(await services.canOpen(contact))) return reply(403, 'denied', { action: ACTION, decision: 'denied' });
      return reply(200, 'allowed', { action: ACTION, decision: 'allowed', guide: GUIDE });
    } catch (error) {
      if (error instanceof ConfigurationError) {
        return reply(503, 'configuration_error', undefined, { setting: error.setting });
      }
      if (error instanceof DependencyError) {
        return reply(502, 'dependency_unavailable', undefined, {
          service: error.service,
          upstreamStatus: error.status,
        });
      }
      return reply(500, 'internal_error');
    }
  };
}
