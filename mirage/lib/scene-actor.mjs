import { DataError } from './data-error.mjs';

const allowedHeaders = new Set(['accept', 'content-type', 'if-match', 'if-none-match', 'prefer']);
const methods = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);

// A scene may finish or fail before it awaits every request. Handle abandoned rejections while
// returning the original promise so an awaiting handler still receives the failure.
function guardRejection(pending) {
  pending.catch(() => {});
  return pending;
}

/** A separate local session for each actor. The host supplies the identity, origin and API path. */
export function createSceneActor({ origin, prefix, headers, signal }) {
  async function request(path, { method = 'GET', headers: extra, body } = {}) {
    signal.throwIfAborted();
    if (typeof path !== 'string' || !path.startsWith(prefix))
      throw new DataError(`A scene actor path must start with ${prefix}.`);
    const url = new URL(path, origin);
    if (url.origin !== origin || !url.pathname.startsWith(prefix) || url.hash)
      throw new DataError('Scene actors can only call the local data API.');
    const supplied = new Headers(extra);
    for (const key of supplied.keys())
      if (!allowedHeaders.has(key)) throw new DataError('Unsupported scene request header.');
    method = method.toUpperCase();
    if (!methods.has(method)) throw new DataError('Unsupported scene request method.');
    return fetch(url, {
      method,
      body,
      signal,
      redirect: 'error',
      headers: {
        ...Object.fromEntries(supplied),
        ...headers,
        'x-paqvilo-local-only': 'true',
      },
    });
  }
  async function checked(method, path, data) {
    const response = await request(path, {
      method,
      ...(data === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new DataError(`Scene request failed with HTTP ${response.status}.`, response.status, 'SceneRequestFailed');
    }
    return response;
  }
  return {
    fetch: (path, init) => guardRejection(request(path, init)),
    get: (path) => guardRejection(checked('GET', path)),
    post: (path, data) => guardRejection(checked('POST', path, data)),
    patch: (path, data) => guardRejection(checked('PATCH', path, data)),
    delete: (path) => guardRejection(checked('DELETE', path)),
  };
}
