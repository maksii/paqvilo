// /_sim/api/time of both hosts: the server's time and the dates of records (time-control.mjs). GET reads it; POST takes one
// action and needs the administration token.
import { sameToken } from './admin-origin.mjs';
import { missingCsrfToken } from './runtime-admin.mjs';

const ROUTE = /^\/(?:_sim|__sim)\/api\/time$/;
/** The /_sim/api prefixes this router answers (status `routes`). */
export const routes = Object.freeze(['/time']);

/** `time()`: the host's time control. An advance runs jobs, so a change does not take the host's change slot. */
export const createTimeRoutes =
  ({ time, csrf, json, jsonObjectBody }) =>
  async (req, res, url) => {
    if (!ROUTE.test(url.pathname)) return false;
    if (req.method === 'GET') {
      json(res, 200, time().status());
      return true;
    }
    if (req.method !== 'POST') return false;
    if (!sameToken(req.headers['x-sim-csrf'], csrf())) throw missingCsrfToken();
    json(res, 200, await time().request(await jsonObjectBody(req)));
    return true;
  };
