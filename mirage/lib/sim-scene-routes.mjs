import { sameToken } from './admin-origin.mjs';
import { DataError } from './data-error.mjs';
import { missingCsrfToken } from './runtime-admin.mjs';

export const SCENE_ROUTES = Object.freeze(['/scenes']);
const route = /^\/(?:_sim|__sim)\/api\/scenes(?:\/([^/]+)\/(start|stop))?$/;

export function createSceneRoutes({ controller, adminToken, json, jsonObjectBody }) {
  return async (req, res, url) => {
    const match = route.exec(url.pathname);
    if (!match) return false;
    const [, id, action] = match;
    if (!action && req.method === 'GET') {
      json(res, 200, controller.list());
      return true;
    }
    if (!action || req.method !== 'POST') return false;
    if (!sameToken(req.headers['x-sim-csrf'], adminToken)) throw missingCsrfToken();
    const body = await jsonObjectBody(req);
    const key = action === 'start' ? 'expectedRunId' : 'runId';
    if (Object.keys(body).some((name) => name !== key)) throw new DataError(`Only ${key} is accepted.`);
    json(res, 200, action === 'start' ? controller.start(id, body.expectedRunId) : controller.stop(id, body.runId));
    return true;
  };
}
