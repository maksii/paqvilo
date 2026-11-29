import { prismError } from './state.mjs';

const segment = (value) => encodeURIComponent(String(value));

/**
 * A client for Refract's `/api/v1` HTTP contract on a loopback endpoint. Domain errors keep Refract's `code`,
 * `status` and `details`; a non-JSON answer is a transport error.
 */
export function refractClient(endpoint, { timeoutMs = 180_000 } = {}) {
  const origin = new URL(endpoint).origin;
  // `timeoutMs` per call replaces the client default (a browser sign-in waits for a person); transport failures carry
  // a code the UI can explain.
  async function request(method, route, body, { signal, raw = false, timeoutMs: limit = timeoutMs } = {}) {
    let response;
    try {
      response = await fetch(`${origin}/api/v1${route}`, {
        method,
        headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(limit)]) : AbortSignal.timeout(limit),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError')
        throw prismError('Refract did not answer in time.', 'refract_timeout', 504);
      throw prismError('Prism cannot reach Refract; it may have stopped.', 'refract_unreachable', 502);
    }
    if (raw && response.ok) return response;
    const text = await response.text();
    let value;
    try {
      value = text ? JSON.parse(text) : null;
    } catch {
      throw prismError(`Refract answered HTTP ${response.status} without JSON.`, 'refract_transport_error', 502);
    }
    if (!response.ok)
      throw prismError(
        value?.message ?? `Refract refused the request (HTTP ${response.status}).`,
        value?.code ?? 'refract_error',
        value?.status ?? response.status,
        value?.details ?? null,
      );
    return value;
  }
  const get = (route, options) => request('GET', route, undefined, options);
  const post = (route, body = {}, options) => request('POST', route, body, options);
  const query = (values) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(values))
      if (value != null && value !== '') search.set(key, String(value));
    return search.size ? `?${search}` : '';
  };
  const session = (id) => `/sessions/${segment(id)}`;
  const control = (id, controlId) => `${session(id)}/controls/${segment(controlId)}`;
  return {
    origin,
    request,
    status: (options) => get('/status', options),
    store: {
      list: ({ query: text, repository, refresh } = {}, options) =>
        get(`/store/plugins${query({ query: text, repository, refresh })}`, options),
      categories: ({ repository, refresh } = {}, options) =>
        get(`/store/categories${query({ repository, refresh })}`, options),
      versions: (packageId, { repository, includePrerelease, refresh } = {}, options) =>
        get(
          `/store/plugins/${segment(packageId)}/versions${query({ repository, includePrerelease, refresh })}`,
          options,
        ),
    },
    plugins: {
      list: (options) => get('/plugins', options),
      factories: (packageId, options) => get(`/plugins/${segment(packageId)}/factories`, options),
      install: (body, options) => post('/plugins/install', body, options),
      update: (packageId, body, options) =>
        post(`/plugins/${segment(packageId)}/update`, { packageId, ...body }, options),
      remove: (packageId, options) => request('DELETE', `/plugins/${segment(packageId)}`, undefined, options),
    },
    connections: {
      list: (options) => get('/connections', options),
      get: (id, options) => get(`/connections/${segment(id)}`, options),
      create: (body, options) => post('/connections', body, options),
      update: (id, body, options) => request('PATCH', `/connections/${segment(id)}`, body, options),
      remove: (id, options) => request('DELETE', `/connections/${segment(id)}`, undefined, options),
      test: (id, options) => post(`/connections/${segment(id)}/test`, undefined, options),
      environments: (id, options) => get(`/connections/${segment(id)}/environments`, options),
      browsers: (options) => get('/connections/browsers', options),
      browserSignIn: (id, options) => post(`/connections/${segment(id)}/browser-auth`, { confirmed: true }, options),
      deviceBegin: (id, options) => post(`/connections/${segment(id)}/device-auth`, undefined, options),
      devicePoll: (id, attemptId, options) =>
        post(`/connections/${segment(id)}/device-auth/${segment(attemptId)}`, undefined, options),
      stringPreview: (body, options) => post('/connections/string-preview', body, options),
    },
    sessions: {
      list: (options) => get('/sessions', options),
      open: (body, options) => post('/sessions', body, options),
      state: (id, options) => get(session(id), options),
      load: (id, options) => post(`${session(id)}/load`, {}, options),
      event: (id, action, options) => post(`${session(id)}/actions/event`, action, options),
      rebind: (id, body, options) => post(`${session(id)}/connection`, body, options),
      duplicate: (id, body, options) => post(`${session(id)}/duplicate`, body, options),
      message: (id, message, options) => post(`${session(id)}/messages`, message, options),
      rows: (id, controlId, { offset = 0, limit = 100 } = {}, options) =>
        get(`${control(id, controlId)}/rows${query({ offset, limit })}`, options),
      gridImage: (id, controlId, { column, row }, options) =>
        get(`${control(id, controlId)}/grid-image${query({ column, row })}`, options),
      paint: (id, controlId, options) => get(`${control(id, controlId)}/paint`, options),
      listPaint: (id, controlId, { column, row } = {}, options) =>
        get(`${control(id, controlId)}/list-paint${query({ column, row })}`, options),
      embeddedBrowser: (id, controlId, revision, options) =>
        post(`${control(id, controlId)}/embedded-browser`, { revision }, options),
      dialog: (id, options) => get(`${session(id)}/dialog`, options),
      answer: (id, dialogId, answer, options) =>
        post(`${session(id)}/dialogs/${segment(dialogId)}/answer`, answer, options),
      clipboard: (id, options) => get(`${session(id)}/clipboard`, options),
      clipboardWrite: (id, text, options) => request('PUT', `${session(id)}/clipboard`, { text }, options),
      files: (id, options) => get(`${session(id)}/files`, options),
      file: (id, fileId, name, options) =>
        request('GET', `${session(id)}/files/${segment(fileId)}/${segment(name)}`, undefined, {
          ...options,
          raw: true,
        }),
      requestClose: (id, body = {}, options) => post(`${session(id)}/request-close`, body, options),
      close: (id, options) => request('DELETE', session(id), undefined, options),
    },
    legacy: {
      parse: (body, options) => post('/legacy/parse', body, options),
      launch: (body, options) => post('/legacy/launch', body, options),
    },
  };
}
