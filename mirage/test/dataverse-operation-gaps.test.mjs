// @test-kind contract: a platform message without a handler keeps the Web API's not-found and is named once in the diagnostics list; a mistyped name is not. Invented schema
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { PLATFORM_OPERATIONS } from '../lib/dataverse-operation-contracts.mjs';
import { PLATFORM_SDK_MESSAGES } from '../lib/dataverse-sdk-message-catalogue.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { accessToken, inventedSecret, jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000a8';
const SECRET = 'PAQVILO_OPERATION_GAP_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000a8';
const bound = (row, name) => `${row}/Microsoft.Dynamics.CRM.${name}`;

async function start(t, options = {}) {
  const state = emptyState();
  state.mappings.z_item = { logicalName: 'z_item', entitySet: 'z_items', idColumn: 'z_itemid', fields: {} };
  state.tables.z_item = [{ z_itemid: ITEM }];
  const { api, store, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state, ...options });
  const findings = [];
  store.onFinding = (finding) => findings.push(finding);
  return { api, token, findings, web: jsonRequests({ api, token }) };
}

test('a message without a handler keeps the 404 of a mistyped name and is reported once', async (t) => {
  const { web, findings } = await start(t);
  const typo = await web('POST', 'DefinitelyATypo', {});
  for (const [method, target] of [
    ['POST', 'send'],
    ['GET', 'DefinitelyATypo()'],
    ['POST', bound(`z_items(${ITEM})`, 'DefinitelyATypo')],
    // Operations Mirage runs, called in a way that finds nothing.
    ['POST', 'WhoAmI'],
    ['GET', 'GrantAccess()'],
    ['POST', 'CreateMultiple'],
    ['GET', 'RetrieveUserPrivileges()'],
    ['POST', 'AddToQueue'],
    // A function of $filter and a row that does not exist.
    ['GET', 'LastWeek()'],
    ['GET', 'z_items(20000000-0000-4000-8000-0000000000ff)'],
  ])
    assert.equal((await web(method, target, method === 'POST' ? {} : undefined)).status, 404, `${method} ${target}`);
  assert.deepEqual(findings, []);

  const answer = await web('POST', 'Send', {});
  assert.deepEqual([answer.status, answer.json.error.code], [404, '0x80060888']);
  assert.equal(answer.text.replaceAll('Send', 'DefinitelyATypo'), typo.text);
  assert.equal((await web('GET', 'Send()')).status, 404);
  assert.equal((await web('POST', bound(`z_items(${ITEM})`, 'Send'), {})).status, 404);
  assert.deepEqual(findings, [
    {
      code: 'OPERATION_NOT_SIMULATED',
      severity: 'warning',
      operation: 'Send',
      status: 404,
      message: "The Dataverse message 'Send' is not simulated as a Web API operation; the call answered 404.",
    },
  ]);
  assert.equal((await web('POST', bound(`z_items(${ITEM})`, 'Assign'), {})).status, 404);
  assert.match(findings[1].message, /'Assign' .*Mirage runs it over SOAP\.$/);
});

test('every platform message is answered or reported, and no operation Mirage runs is reported', async (t) => {
  const { web, findings } = await start(t);
  const contracts = new Set(PLATFORM_OPERATIONS.map(([, { Name }]) => Name));
  const silent = [];
  for (const name of new Set([...Object.keys(PLATFORM_SDK_MESSAGES), ...contracts])) {
    const before = findings.length;
    const { status } = await web('POST', name, {});
    // A contract may be a function or bound to a table: those answer 404 here and are simulated.
    if (status === 404 && !contracts.has(name) && findings.length === before) silent.push(name);
  }
  assert.deepEqual(silent, ['RetrieveAttribute'], 'a registered function, which a POST does not find');
  assert.ok(findings.length > 50);
  assert.deepEqual(
    findings.filter(({ operation }) => contracts.has(operation)).map(({ operation }) => operation),
    ['CreateWorkflowFromTemplate', 'ExecuteWorkflow'],
    'only a host with workflows registers these two',
  );
});

test('a registered operation of such a name is not reported, and a $batch part is', async (t) => {
  const provider = {
    install: ({ registry }) =>
      registry.register({ name: 'Send', kind: 'action', binding: 'unbound', handle: () => undefined }),
  };
  const own = await start(t, { extensions: [...EXTENSIONS, provider] });
  assert.ok((await own.web('POST', 'Send', {})).status < 300);
  assert.deepEqual(own.findings, []);

  const { api, token, findings } = await start(t);
  const part = (name) =>
    [
      '--b',
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      '',
      `GET ${name}() HTTP/1.1`,
      '',
      '',
    ].join('\r\n');
  const batch = await fetch(`${api.origin}/api/data/v9.2/$batch`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'multipart/mixed; boundary=b',
      prefer: 'odata.continue-on-error',
    },
    body: `${part('DefinitelyATypo')}\r\n${part('Import')}\r\n--b--\r\n`,
  });
  assert.equal((await batch.text()).match(/HTTP\/1\.1 404/g)?.length, 2);
  assert.deepEqual(
    findings.map(({ operation: name }) => name),
    ['Import'],
  );
});

test('the diagnostics of a site list the message', async (t) => {
  const owned = ownedFixture(t);
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-operation-gap-'));
  owned.remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'portal'));
  await fs.writeFile(path.join(dir, 'portal', 'website.yml'), 'adx_websiteid: fixture\nadx_name: Invented site');
  inventedSecret(t, SECRET);
  const applications = [
    { appId: APP, displayName: 'Contoso', secretEnvironmentVariable: SECRET, roles: ['System Administrator'] },
  ];
  const app = await createSimulator({
    sourceDir: path.join(dir, 'portal'),
    stateFile: path.join(dir, 'state.json'),
    projectRoot: dir,
    port: 0,
    watch: false,
    dataverse: { enabled: true, port: 0, tds: { enabled: false }, applications },
  });
  owned.add(() => app.close());
  const { origin, authority } = app.dataverse;
  const web = jsonRequests({ api: { origin }, token: await accessToken({ origin, authority }, APP, SECRET) });
  for (const name of ['RetrieveMembers', 'DefinitelyATypo', 'RetrieveMembers'])
    assert.equal((await web('POST', name, {})).status, 404);
  const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
  assert.deepEqual(
    diagnostics.filter(({ code }) => code === 'OPERATION_NOT_SIMULATED').map(({ operation }) => operation),
    ['RetrieveMembers'],
  );
});
