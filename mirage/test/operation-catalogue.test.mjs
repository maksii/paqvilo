// @test-kind contract: the operations catalogue (lib/operation-catalogue.mjs) and its /_sim/api/operations administration are Paqvilo design; tests that assert the hosted flow API carry their own kind
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  importSolutionOperationSources,
  operationCatalogue,
  validateOperationOverrides,
} from '../lib/operation-catalogue.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { operationFixture } from './operation-fixture.mjs';

const flow = 'f0000000-0000-4000-8000-000000000002';
const standalone = 'f0000000-0000-4000-8000-000000000003';

test('catalogue discovery covers consumers and unlinked solution workflows without guessed routes', () => {
  const items = operationCatalogue({
    portal: {
      serverLogics: [{ id: 'logic', name: 'Calculate', file: '/invented.js' }],
      cloudFlows: [{ id: 'consumer', name: 'Echo', processId: flow, path: '/_api/cloudflow/echo' }],
    },
    workflows: new Map([
      [flow, { file: '/echo.json' }],
      [standalone, { name: 'Unlinked', file: '/unlinked.json' }],
    ]),
  });
  assert.equal(items.length, 3);
  assert.equal(items[0].mode, 'placeholder');
  assert.equal(items[1].mode, 'placeholder');
  assert.equal(items[2].path, null);
  assert.equal(items[2].configurable, true);
  assert.equal(items[2].mode, 'placeholder');
  assert.equal(items[2].contract.supported, false);
  assert.throws(() => validateOperationOverrides({ 'server-logic:logic': { mode: 'eval' } }), /mode/);
  assert.throws(() => validateOperationOverrides({ 'server-logic:logic': { mode: 'mock', status: 201.5 } }), /integer/);
  assert.throws(
    () => validateOperationOverrides({ 'server-logic:logic': { mode: 'mock', url: 'https://invalid.example' } }),
    /Unknown/,
  );
});

test('enhanced solution-only server logic is discovered for the selected website, opt-in and reload follow its real source', async (t) => {
  const { app, dir } = await operationFixture(t, { solutionComponents: true });
  const items = (await (await fetch(app.url + '/__sim/api/operations')).json()).items;
  const selected = items.filter((item) => item.name === 'Solution logic');
  assert.equal(selected.length, 1);
  assert.equal(selected[0].mode, 'placeholder');
  const configure = await fetch(app.url + '/__sim/api/operations/' + encodeURIComponent(selected[0].key), {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: '{"mode":"exported"}',
  });
  assert.equal(configure.status, 200);
  assert.deepEqual(JSON.parse((await (await fetch(app.url + selected[0].path)).json()).data), { fromSolution: true });
  const before = app.state().status.sourceFingerprint;
  await fs.writeFile(
    path.join(dir, 'solution/powerpagecomponents/logic/filecontent/logic.sl'),
    'function get(){return JSON.stringify({reloaded:true});}',
  );
  await app.reload();
  assert.notEqual(app.state().status.sourceFingerprint, before);
  assert.deepEqual(JSON.parse((await (await fetch(app.url + selected[0].path)).json()).data), { reloaded: true });
});

// @test-kind contract: the later Solution layer decides whether a server logic is active
test('a later Solution layer deactivates a server logic of an earlier one, and a later active copy brings it back', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'solution-layers-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const layer = async (name, logics) => {
    for (const [number, statecode] of Object.entries(logics)) {
      const folder = path.join(dir, name, 'powerpagecomponents', `x_logic${number}`);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(
        path.join(folder, 'powerpagecomponent.xml'),
        `<powerpagecomponent powerpagecomponentid="77777777-7777-4777-8777-00000000000${number}"><content>{}</content><name>x_logic${number}</name><powerpagecomponenttype>35</powerpagecomponenttype><powerpagesiteid><powerpagesiteid>site</powerpagesiteid></powerpagesiteid><statecode>${statecode}</statecode></powerpagecomponent>`,
      );
    }
    return { dir: path.join(dir, name) };
  };
  const on = await layer('on', { 1: 0, 2: 0 });
  const off = await layer('off', { 1: 1 });
  const names = async (...layers) =>
    (await importSolutionOperationSources(layers, { id: 'site' })).serverLogics.map((logic) => logic.name).toSorted();
  assert.deepEqual(await names(on), ['x_logic1', 'x_logic2']);
  assert.deepEqual(await names(on, off), ['x_logic2']);
  assert.deepEqual(await names(off, on), ['x_logic1', 'x_logic2']);
});

// @test-kind contract+observation+security: catalogue modes and mocks are Paqvilo design and a caller without the role is refused; the flow API answers (eventData input, a flow that runs with an input of another type than its declared schema states, IncorrectFlowId for a workflow without a consumer) follow hosted session F8 envelope and roles groups (paqvilo-developer hosted-f8 summary-F8.md)
test('discovered placeholders, automatic declarative flows and editable responses stay local and role guarded', async (t) => {
  const { app } = await operationFixture(t);
  const csrf = app.csrf;
  const admin = (route, method = 'GET', body) =>
    fetch(app.url + '/__sim/api' + route, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const inventory = await (await admin('/operations')).json();
  assert.equal(inventory.items.length, 3);
  const logic = inventory.items.find((item) => item.kind === 'server-logic');
  assert.equal(logic.mode, 'placeholder');
  assert.equal((await fetch(app.url + logic.path)).status, 501);
  const echo = inventory.items.find((item) => item.name === 'Echo');
  assert.equal(echo.mode, 'exported');
  const trigger = (body) =>
    fetch(app.url + echo.path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        __RequestVerificationToken: csrf,
        'x-requested-with': 'XMLHttpRequest',
      },
      body: JSON.stringify({ eventData: JSON.stringify(body) }),
    });
  assert.deepEqual(await (await trigger({ Message: 'Local' })).json(), { Message: 'Local' });
  // The declared schema says text: the flow runs and gets the number unchanged (recorded 2027-01-01 on a hosted standard
  // Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each).
  const otherType = await trigger({ Message: 12 });
  assert.equal(otherType.status, 200);
  assert.deepEqual(await otherType.json(), { Message: 12 });
  const route = '/operations/' + encodeURIComponent(logic.key);
  assert.equal(
    (
      await fetch(app.url + '/__sim/api' + route, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: '{"mode":"mock"}',
      })
    ).status,
    403,
  );
  assert.equal((await admin(route, 'PATCH', { mode: 'mock', status: 200, body: { edited: true } })).status, 200);
  assert.deepEqual(JSON.parse((await (await fetch(app.url + logic.path)).json()).data), { edited: true });
  assert.equal((await admin(route, 'PATCH', { mode: 'exported' })).status, 200);
  assert.deepEqual(JSON.parse((await (await fetch(app.url + logic.path)).json()).data), { source: true });
  assert.equal((await admin(route, 'DELETE')).status, 200);
  assert.equal((await fetch(app.url + logic.path)).status, 501);
  assert.equal(
    (await admin('/operations/' + encodeURIComponent('cloud-flow:' + standalone), 'PATCH', { mode: 'mock' })).status,
    200,
  );
  const unlinked = (await (await admin('/operations')).json()).items.find((item) => item.processId === standalone);
  assert.equal(unlinked.mode, 'mock');
  assert.equal(unlinked.path, null);
  // A mocked flow without a consumer still has no route: its process id is not a consumer's, so IncorrectFlowId.
  const unrouted = await fetch(app.url + '/_api/cloudflow/v1.0/trigger/' + standalone, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      __RequestVerificationToken: csrf,
      'x-requested-with': 'XMLHttpRequest',
    },
    body: JSON.stringify({ eventData: '{}' }),
  });
  assert.equal(unrouted.status, 404);
  assert.deepEqual(await unrouted.json(), { ErrorCode: '00000005', Message: 'IncorrectFlowId' });
  assert.equal((await admin(route, 'PATCH', { mode: 'handler' })).status, 409);
  assert.equal(
    (await admin('/config', 'PATCH', { identity: { id: 'person', roles: [], roleSource: 'override' } })).status,
    200,
  );
  assert.equal((await trigger({ Message: 'Blocked' })).status, 403);
  assert.equal((await fetch(app.url + logic.path)).status, 403);
  assert.equal(
    (await admin('/operations/' + encodeURIComponent(echo.key), 'PATCH', { mode: 'mock', body: { secret: true } }))
      .status,
    200,
  );
  assert.equal((await trigger({ Message: 'Still blocked' })).status, 403);
});

test('unlinked Request configuration does not invent an endpoint; activated Dataverse sources require a backend profile', () => {
  const request = {
    file: '/invented-request.json',
    active: true,
    definition: {
      properties: {
        definition: {
          triggers: { request: { type: 'Request', kind: 'powerpages', inputs: { schema: { type: 'object' } } } },
          actions: { response: { type: 'Response', kind: 'powerpages', inputs: { statusCode: 200, body: 'owned' } } },
        },
      },
    },
  };
  const automatic = {
    file: '/invented-row.json',
    active: true,
    definition: {
      properties: {
        definition: {
          triggers: {
            row: {
              type: 'OpenApiConnectionWebhook',
              inputs: {
                host: {
                  apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps',
                  operationId: 'SubscribeWebhookTrigger',
                },
                parameters: {
                  'subscriptionRequest/entityname': 'widget',
                  'subscriptionRequest/message': 4,
                  'subscriptionRequest/scope': 4,
                  'subscriptionRequest/filteringattributes': '',
                },
              },
            },
          },
          actions: { message: { type: 'Compose', inputs: "@triggerBody()?['SdkMessage']" } },
        },
      },
    },
  };
  const catalogue = (workflow, handlers) =>
    operationCatalogue({ portal: {}, workflows: new Map([[standalone, workflow]]), handlers })[0];
  const sourceOnly = catalogue(request);
  assert.equal(sourceOnly.configurable, true);
  assert.equal(sourceOnly.path, null);
  assert.equal(sourceOnly.mode, 'placeholder');
  const mocked = operationCatalogue({
    portal: {},
    workflows: new Map([[standalone, request]]),
    overrides: { ['cloud-flow:' + standalone]: { mode: 'mock' } },
  })[0];
  assert.equal(mocked.mode, 'mock');
  assert.equal(mocked.path, null);
  assert.equal(catalogue(automatic).mode, 'placeholder');
  const handlers = { flowIdentities: new Map([[standalone, { userId: 'invented-backend' }]]) };
  assert.equal(catalogue(automatic, handlers).mode, 'exported');
  assert.equal(catalogue({ ...automatic, active: false }, handlers).mode, 'placeholder');
  assert.equal(catalogue({ ...automatic, active: null }, handlers).mode, 'placeholder');
});
