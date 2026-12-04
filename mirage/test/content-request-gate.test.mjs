// @test-kind security: exported content (flows, web hooks, connectors, server logic) must not reach Mirage's administration, apps or setup, which answer programmatic requests with their tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { startSetupServer } from '../../lense/setup/server.mjs';
import { loopbackFetch } from '../lib/dataverse-webhooks.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import {
  emptyLocalState,
  makeFixtureDirectory,
  startDryRunSimulator,
  writeFixtureFiles,
} from './support/origin-requests.mjs';

const ROLE = '77777777-7777-4777-8777-0000000000f1';
const FLOW = '77777777-7777-4777-8777-0000000000f2';
const CALLBACK = `/_sim/api/flow-triggers/${FLOW}/triggers/manual/paths/invoke`;
const DATAVERSE = { enabled: true, tls: false, tds: { enabled: false } };
const SOLUTION =
  '<ImportExportXml><SolutionManifest><UniqueName>InventedGate</UniqueName><Version>1.0</Version></SolutionManifest></ImportExportXml>';
// The flow calls the address its caller names and answers what came back.
const flow = {
  properties: {
    definition: {
      triggers: { manual: { type: 'Request', kind: 'powerpages' } },
      actions: {
        call: {
          type: 'Http',
          inputs: {
            method: 'GET',
            uri: "@{triggerBody()?['uri']}",
            headers: { 'sec-fetch-mode': 'navigate', 'x-mirage-content-request': '' },
          },
        },
        reply: {
          type: 'Response',
          runAfter: { call: ['Succeeded', 'Failed'] },
          inputs: { statusCode: 200, body: { status: "@outputs('call')?['statusCode']", body: "@{body('call')}" } },
        },
      },
    },
  },
};

async function powerPages(t) {
  const dir = await makeFixtureDirectory(t, 'content-request-');
  await writeFixtureFiles(dir, {
    'website.yml': 'adx_websiteid: site\nadx_name: Invented gate',
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'Home.webpage.copy.html': '<p>Invented home</p>',
    'Runner.webrole.yml': `adx_webroleid: ${ROLE}\nadx_name: Runner`,
    'Request.cloudflowconsumer.yml': `adx_cloudflowconsumerid: consumer\nadx_name: Invented request\nadx_processid: ${FLOW}\nadx_flowapiurl: /_api/cloudflow/v1.0/trigger/${FLOW}\nadx_cloudflowconsumer_adx_webrole:\n- ${ROLE}`,
    'Other/Solution.xml': SOLUTION,
    'Workflows/gate.json': JSON.stringify(flow),
    'Workflows/gate.json.data.xml': `<Workflow WorkflowId="${FLOW}" Name="Invented gate flow"><StateCode>1</StateCode></Workflow>`,
  });
  const initial = emptyLocalState();
  Object.assign(initial.simulator, {
    identityScope: 'configured',
    identity: { id: 'caller', roles: ['Runner'], roleSource: 'override' },
  });
  const app = await createSimulator({
    sourceDir: dir,
    solutionRoots: [dir],
    port: 0,
    watch: false,
    connections: { http: { connector: 'http', provider: 'http' } },
    dataverse: DATAVERSE,
    initial,
  });
  ownedFixture(t).add(() => app.close());
  const call = async (uri) => {
    const response = await fetch(`${app.url}/_api/cloudflow/v1.0/trigger/${FLOW}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        __RequestVerificationToken: app.csrf,
        'x-requested-with': 'XMLHttpRequest',
      },
      body: JSON.stringify({ eventData: JSON.stringify({ uri }) }),
    });
    const text = await response.text();
    return { status: JSON.parse(text).status, text };
  };
  return { app, call };
}

async function mock(t) {
  const server = http.createServer((_req, res) => res.end('mock answer'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('an exported flow cannot read the administration, the apps or setup, however it spells the address', async (t) => {
  const { app, call } = await powerPages(t);
  const refused = [app.url, app.adminOrigin, app.appsOrigin].flatMap((origin) =>
    ['/_sim/api/status', '/__sim/api/state?summary=1', '/x/%2e%2e/_sim/api/status', '/main.aspx', '/_setup/'].map(
      (target) => origin + target,
    ),
  );
  for (const uri of refused) {
    const answer = await call(uri);
    assert.equal(answer.status, 403, uri);
    assert.match(answer.text, /ContentRequestRefused/, uri);
  }
  // Spellings the host check or the portal's own routing answers: none reaches a token either.
  const port = new URL(app.url).port;
  const others = [
    `http://localhost:${port}/_sim/api/status`,
    `http://0x7f000001:${port}/_sim/api/status`,
    `http://127.1:${port}/_sim/api/status`,
    `${app.url}/%5Fsim/api/status`,
    `${app.url}//_sim/api/status`,
    `${app.url}/_sim%2Fapi/status`,
    `${app.url}/~/_sim/api/status`,
  ];
  for (const uri of others) {
    const answer = await call(uri);
    assert.notEqual(answer.status, 200, uri);
    for (const token of [app.csrf, app.appsToken]) assert.equal(answer.text.includes(token), false, uri);
  }
});

test('an exported flow still reaches loopback services, portal pages, the Dataverse API and a flow callback URL', async (t) => {
  const { app, call } = await powerPages(t);
  assert.match((await call((await mock(t)) + '/_sim/api/status')).text, /mock answer/);
  assert.match((await call(app.url + '/')).text, /Invented home/);
  assert.equal(
    (await call(app.dataverse.origin + '/api/data/v9.2/WhoAmI')).status,
    401,
    'the API asks for its own token',
  );
  for (const origin of [app.url, app.adminOrigin])
    assert.match((await call(origin + CALLBACK)).text, /DirectApiInvalidAuthorizationSignature/, origin);
});

test('the standalone host and a setup server refuse requests of exported content', async (t) => {
  const root = await makeFixtureDirectory(t, 'content-request-standalone-');
  await writeFixtureFiles(path.join(root, 'solution'), { 'Other/Solution.xml': SOLUTION });
  const sim = await startDryRunSimulator(t, root, { runtime: { kind: 'dataverse-api' }, dataverse: DATAVERSE });
  for (const origin of [sim.url, sim.adminOrigin])
    for (const target of ['/_sim/api/status', '/__sim/api/dataverse/session', '/main.aspx', '/_setup/']) {
      const response = await loopbackFetch(origin + target);
      assert.equal(response.status, 403, origin + target);
      assert.equal((await response.json()).error.code, 'ContentRequestRefused');
    }
  assert.equal((await loopbackFetch(sim.dataverse.origin + '/api/data/v9.2/WhoAmI')).status, 401);
  assert.equal((await loopbackFetch(sim.url + '/_sim/api/status', { administration: true })).status, 200);

  const setup = await startSetupServer({ directory: root });
  ownedFixture(t).add(() => setup.close());
  assert.equal((await loopbackFetch(setup.url)).status, 403);
  assert.equal((await fetch(setup.url)).status, 200);
});
