// A loopback server in the place of the external hosts whose files localResources maps.
import http from 'node:http';
import { ownedFixture } from '../../testing/owned-fixture.mjs';

/**
 * Serves `answers`, `{ path: [status, headers, body] }`. `request` sends the request for an external URL here (the
 * library itself accepts https only), and `requests` lists the paths that were asked for.
 */
export async function externalHost(t, answers) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const [status, headers, body] = answers[req.url] ?? [404, {}, 'missing'];
    res.writeHead(status, headers).end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
  const request = (url, options) => {
    const { pathname, search } = new URL(url);
    return fetch(`http://127.0.0.1:${server.address().port}${pathname}${search}`, options);
  };
  return { requests, request, answers };
}
