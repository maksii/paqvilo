// Independent loopback service for plugin-clr-outbound.test.mjs.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';
import { clientCredentialsCall } from '../support/web-api.mjs';

const outcomes = [];
// A synchronous Create commits after its step returns: until then an update of its row is an upsert of a new one. The
// test says when the creates have answered.
const committed = workerData?.afterCommit ? once(parentPort, 'message') : null;
const server = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  if (!workerData) {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: 'http://example.invalid/x' }).end();
      return;
    }
    parentPort.postMessage({ method: request.method, url: request.url, body });
    response.writeHead(200, { 'content-type': 'text/plain' }).end('Form received');
    return;
  }
  response.writeHead(202).end(async () => {
    const { api, appId, secret } = workerData;
    await committed;
    const call = await clientCredentialsCall(api, appId, secret);
    const who = await call('GET', 'WhoAmI');
    const result = who.ok
      ? await call('PATCH', 'fx_widgets(' + body + ')', { fx_note: (await who.json()).UserId })
      : who;
    // A refusal reports its body, so a failed run names its cause.
    outcomes.push(result.ok ? result.status : `${result.status} ${await result.text()}`);
    if (outcomes.length === 2) parentPort.postMessage(outcomes);
  });
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
