// Independent loopback service for plugin-clr-outbound.test.mjs.
import { createServer } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';
import { clientCredentialsCall } from '../support/web-api.mjs';

const outcomes = [];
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
    const call = await clientCredentialsCall(api, appId, secret);
    const who = await call('GET', 'WhoAmI');
    const result = who.ok
      ? await call('PATCH', 'fx_widgets(' + body + ')', { fx_note: (await who.json()).UserId })
      : who;
    outcomes.push(result.status);
    if (outcomes.length === 2) parentPort.postMessage(outcomes);
  });
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
