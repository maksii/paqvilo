// @test-kind contract: a failed item of an ExecuteMultiple or a $batch is a DATAVERSE_API diagnostic like a failed request of its own, and the request log counts the failed items of each batch; invented schema
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { accessToken, inventedSecret } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000b1';
const SECRET = 'PAQVILO_BATCH_DIAGNOSTICS_TEST_SECRET';
const MISSING = '20000000-0000-4000-8000-0000000000b1';
const EMPTY = '00000000-0000-0000-0000-000000000000';
const PARTS = '/api/data/v9.2/x_parts';
const SOAP_PATH = '/XRMServices/2011/Organization.svc/web';
const NAMESPACES =
  'xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:a="http://schemas.microsoft.com/xrm/2011/Contracts" ' +
  'xmlns:l="http://schemas.microsoft.com/xrm/2012/Contracts" xmlns:c="http://www.w3.org/2001/XMLSchema" ' +
  'xmlns:b="http://schemas.datacontract.org/2004/07/System.Collections.Generic" ' +
  'xmlns:i="http://www.w3.org/2001/XMLSchema-instance"';

const pair = (key, value) =>
  `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</a:KeyValuePairOfstringanyType>`;
const request = (name, parameters, tag = 'l:OrganizationRequest') =>
  `<${tag} i:type="a:${name}Request"><a:Parameters>${parameters}</a:Parameters><a:RequestName>${name}</a:RequestName></${tag}>`;
const target = (id, name) =>
  pair(
    'Target',
    `<b:value i:type="a:Entity"><a:Attributes>${pair('x_name', `<b:value i:type="c:string">${name}</b:value>`)}</a:Attributes><a:Id>${id}</a:Id><a:LogicalName>x_part</a:LogicalName></b:value>`,
  );
const collection = (items) =>
  pair('Requests', `<b:value i:type="l:OrganizationRequestCollection">${items.join('')}</b:value>`);
const settings = (continueOnError, returnResponses) =>
  pair(
    'Settings',
    `<b:value i:type="l:ExecuteMultipleSettings"><l:ContinueOnError>${continueOnError}</l:ContinueOnError><l:ReturnResponses>${returnResponses}</l:ReturnResponses></b:value>`,
  );
const MISSING_UPDATE = request('Update', target(MISSING, 'two'));
const ITEMS = [request('Create', target(EMPTY, 'one')), MISSING_UPDATE, request('Create', target(EMPTY, 'three'))];

async function start(t) {
  inventedSecret(t, SECRET);
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    watch: false,
    port: 0,
    simulation: { level: 'dry-run' },
    dataverse: {
      enabled: true,
      tls: false,
      port: 0,
      tds: { enabled: false },
      applications: [
        {
          appId: APP,
          displayName: 'Invented client',
          secretEnvironmentVariable: SECRET,
          roles: ['System Administrator'],
        },
      ],
    },
    initial: {
      mappings: {
        x_part: {
          logicalName: 'x_part',
          entitySet: 'x_parts',
          idColumn: 'x_partid',
          nameColumn: 'x_name',
          ownership: 'UserOwned',
          fields: { x_name: { dataverseType: 'nvarchar' } },
        },
      },
      tables: { x_part: [] },
    },
  });
  ownedFixture(t).add(() => sim.close());
  const { origin, tenantId } = sim.state().dataverse;
  const token = await accessToken({ origin, authority: `${origin}/${tenantId}` }, APP, SECRET);
  const admin = async (route) => (await fetch(`${sim.url}/_sim/api/${route}`)).json();
  const known = new Set();
  // The one entry that a request adds to the log, which is written when the answer is finished, and its diagnostics.
  const outcome = async (path) => {
    for (;;) {
      const { requests } = await admin('dataverse/requests');
      const entry = requests.find((item) => item.path === path && !known.has(item.requestId));
      if (!entry) {
        await new Promise((resolve) => setImmediate(resolve));
        continue;
      }
      known.add(entry.requestId);
      const { diagnostics } = await admin('diagnostics');
      return { entry, diagnostics: diagnostics.filter((item) => item.requestId === entry.requestId) };
    }
  };
  const send = async (path, headers, body) => {
    const response = await fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, ...headers },
      body,
    });
    return { status: response.status, text: await response.text(), ...(await outcome(path)) };
  };
  return {
    admin,
    soap: (body) =>
      send(
        SOAP_PATH,
        {
          'content-type': 'text/xml; charset=utf-8',
          soapaction: '"http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/Execute"',
        },
        `<s:Envelope ${NAMESPACES}><s:Body><Execute xmlns="http://schemas.microsoft.com/xrm/2011/Contracts/Services">${body}</Execute></s:Body></s:Envelope>`,
      ),
    batch: (lines, headers = {}) =>
      send(
        '/api/data/v9.2/$batch',
        { 'content-type': 'multipart/mixed; boundary=b', ...headers },
        [...lines, '--b--', ''].join('\r\n'),
      ),
  };
}

const MISSING_FAULT = {
  code: 'DATAVERSE_API',
  message: 'dataverse request failed',
  severity: 'warning',
  requestPath: SOAP_PATH,
  status: 500,
  operation: 'Update',
  table: 'x_part',
  errorCode: '0x80040217',
  reason: `Entity 'x_part' With Id = ${MISSING} Does Not Exist`,
};

test('each failed item of an ExecuteMultiple is reported, whatever its settings ask for', async (t) => {
  const { soap } = await start(t);
  // The items of the answer are those that the platform's documentation lists for the four combinations.
  for (const [continueOnError, returnResponses, indexes] of [
    [true, true, ['0', '1', '2']],
    [true, false, ['1']],
    [false, true, ['0', '1']],
    [false, false, ['1']],
  ]) {
    const answer = await soap(
      request('ExecuteMultiple', collection(ITEMS) + settings(continueOnError, returnResponses), 'request'),
    );
    const label = `ContinueOnError ${continueOnError}, ReturnResponses ${returnResponses}`;
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(
      [...answer.text.matchAll(/<l:RequestIndex>(\d)</g)].map((match) => match[1]),
      indexes,
      label,
    );
    assert.equal(answer.diagnostics.length, 1, label);
    assert.partialDeepStrictEqual(answer.diagnostics[0], { ...MISSING_FAULT, itemIndex: 1 }, label);
    assert.partialDeepStrictEqual(answer.entry, { operation: 'ExecuteMultiple', status: 200, failedItems: 1 }, label);
  }
  const clean = await soap(request('ExecuteMultiple', collection([ITEMS[0]]) + settings(true, true), 'request'));
  assert.deepEqual([clean.entry.failedItems, clean.diagnostics], [0, []]);
});

test('a SOAP request that faults is reported as its item in a batch is, and a transaction names the item that failed', async (t) => {
  const { soap } = await start(t);
  const single = await soap(request('Update', target(MISSING, 'two'), 'request'));
  assert.equal(single.status, 500);
  assert.equal(single.diagnostics.length, 1);
  assert.partialDeepStrictEqual(single.diagnostics[0], MISSING_FAULT);
  assert.equal(single.diagnostics[0].itemIndex, undefined);
  assert.equal(single.entry.failedItems, undefined);
  const transaction = await soap(request('ExecuteTransaction', collection(ITEMS), 'request'));
  assert.equal(transaction.status, 500);
  assert.equal(transaction.diagnostics.length, 1);
  assert.partialDeepStrictEqual(transaction.diagnostics[0], { ...MISSING_FAULT, itemIndex: 1 });
});

test('a batch of many failing items lists the first 100 and counts the rest', async (t) => {
  const { soap } = await start(t);
  const answer = await soap(
    request('ExecuteMultiple', collection(Array(103).fill(MISSING_UPDATE)) + settings(true, false), 'request'),
  );
  assert.equal(answer.entry.failedItems, 103);
  assert.equal(answer.diagnostics.length, 101);
  assert.equal(answer.diagnostics[99].itemIndex, 99);
  assert.equal(answer.diagnostics[100].reason, '3 more items of this batch failed.');
});

const part = (method, url, { body = '', contentId } = {}) => [
  'Content-Type: application/http',
  'Content-Transfer-Encoding: binary',
  ...(contentId ? [`Content-ID: ${contentId}`] : []),
  '',
  `${method} ${url} HTTP/1.1`,
  'Content-Type: application/json',
  '',
  body,
  '',
];
const BATCH = [
  '--b',
  ...part('GET', PARTS),
  '--b',
  ...part('GET', `${PARTS}(${MISSING})?$select=x_name`),
  '--b',
  'Content-Type: multipart/mixed; boundary=cs',
  '',
  '--cs',
  ...part('POST', PARTS, { body: '{"x_name":"rolled back"}', contentId: 1 }),
  '--cs',
  ...part('PATCH', `${PARTS}(${MISSING})`, { body: '{"x_unknown":1}', contentId: 2 }),
  '--cs--',
  '',
  '--b',
  ...part('GET', PARTS),
];

test('each failed request of a $batch is reported by its place among the parts of the request log', async (t) => {
  const { batch, admin } = await start(t);
  const whole = await batch(BATCH, { prefer: 'odata.continue-on-error' });
  assert.equal(whole.status, 200, whole.text);
  assert.equal(whole.entry.failedItems, 2);
  const shown = ({ itemIndex, operation, table, status, errorCode, requestPath }) => [
    itemIndex,
    operation,
    table,
    status,
    errorCode,
    requestPath,
  ];
  const read = [1, 'GET', 'x_part', 404, '0x80040217', `${PARTS}(${MISSING})`];
  assert.deepEqual(whole.diagnostics.map(shown), [
    read,
    [3, 'PATCH', 'x_part', 400, '0x80048d19', `${PARTS}(${MISSING})`],
  ]);
  for (const { itemIndex, operation, requestPath } of whole.diagnostics)
    assert.partialDeepStrictEqual(whole.entry.parts[itemIndex], { method: operation, path: requestPath });
  assert.match(whole.diagnostics[0].reason, /Does Not Exist/);
  // Without continue-on-error the batch ends at the first failure and answers its status.
  const ended = await batch(BATCH);
  assert.deepEqual([ended.status, ended.entry.failedItems], [404, 1]);
  assert.deepEqual(ended.diagnostics.map(shown), [read]);
  const { groups } = await admin('dataverse/requests/groups');
  assert.partialDeepStrictEqual(
    groups.find((group) => group.path.endsWith('$batch')),
    { count: 2, failed: 1, failedItems: 3 },
  );
});
