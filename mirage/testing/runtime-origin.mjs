export function runtimeOrigin(value) {
  const url = URL.parse(value);
  if (
    url?.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Runtime origin must be an HTTP loopback origin without credentials, path or query.');
  return url.origin;
}
