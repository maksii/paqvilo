// @test-kind security: the commit requires write on the existing row even if the caller could start and stage the upload
// Hardening of the loopback Dataverse Web API against hostile input: a block upload naming an existing note, column security
// on RetrieveDuplicates, deeply nested bodies and options, a column bag of thousands of names and a table named after an
// Object.prototype member. Invented x_ schema, loopback only; each test declares its kind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { columnBagOrder } from '../lib/dataverse-column-bag.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { MODES, b64, routingApi } from './storage-routing-fixture.mjs';
import { ITEM, start } from './dataverse-b3-fixture.mjs';

const NOTE = '40000000-0000-4000-8000-0000000000b1';
const GADGET_A = '40000000-0000-4000-8000-0000000000a1';
const GADGET_B = '40000000-0000-4000-8000-0000000000a2';
const RULE = '40000000-0000-4000-8000-0000000000d1';
const RULE_CONDITION = '40000000-0000-4000-8000-0000000000d2';
const APP_ID = '40000000-0000-4000-8000-0000000000c1';
const BASIC_APP_ID = '40000000-0000-4000-8000-0000000000c2';
const SECRET_VAR = 'PAQVILO_WEBAPI_HARDENING_TEST_SECRET';

const streamText = async (body) => {
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};

async function stageNoteUpdate(t, mode, roles) {
  const h = await routingApi(t, { storage: mode.storage, roles });
  const body = b64('invented original note body');
  const created = await h.call('POST', 'annotations', {
    annotationid: NOTE,
    subject: 'Invented note',
    filename: 'note.txt',
    mimetype: 'text/plain',
    documentbody: body,
  });
  assert.equal(created.status, 204);
  await h.settle();
  const stored = () => h.store.tableRows('annotation').find((row) => row.annotationid === NOTE);
  const before = structuredClone(stored());
  const rows = h.store.tableRows('annotation').length;
  const key = before.__blobkey;
  assert.equal(Boolean(key), mode.storage, 'a routed note keeps its bytes under a blob key');

  const Target = {
    '@odata.type': 'Microsoft.Dynamics.CRM.annotation',
    annotationid: NOTE,
    filename: 'other.txt',
    mimetype: 'text/plain',
  };
  const init = await h.call('POST', 'InitializeAnnotationBlocksUpload', { Target });
  assert.equal(init.status, 200);
  const token = init.json.FileContinuationToken;
  const block = b64('block-0');
  const upload = await h.call('POST', 'UploadBlock', {
    BlockId: block,
    BlockData: b64('replacement bytes'),
    FileContinuationToken: token,
  });
  assert.equal(upload.status, 204);

  const commit = () =>
    h.call('POST', 'CommitAnnotationBlocksUpload', {
      Target,
      BlockList: [block],
      FileContinuationToken: token,
    });
  return { h, body, before, rows, key, stored, commit };
}

for (const mode of MODES) {
  test(`a note block upload without write access leaves the existing note's bytes unchanged, ${mode.label}`, async (t) => {
    const { h, body, before, rows, key, stored, commit } = await stageNoteUpdate(t, mode, ['Basic User']);
    await removeBasicPrivilege(h.store, 'prvWriteNote');
    const refused = await commit();
    assert.equal(refused.status, 403);
    assert.ok(refused.json?.error?.message, 'the refusal carries an error');
    await h.settle();

    assert.deepEqual(stored(), before, 'the stored note row is unchanged');
    assert.equal(h.store.tableRows('annotation').length, rows, 'no note row was added');
    const read = await h.call('GET', `annotations(${NOTE})?$select=documentbody,filename`);
    assert.equal(read.status, 200);
    assert.equal(read.json.documentbody, body);
    assert.equal(read.json.filename, 'note.txt');
    if (mode.storage) {
      const blob = await h.provider.get(key);
      assert.equal(await streamText(blob.body), 'invented original note body');
    }
  });

  // @test-kind observation: live cov14-notes/1797787298783 notes.first and notes.second commit and after, same owner and unbound note
  test(`a caller with write access replaces the bytes of the note it named, ${mode.label}`, async (t) => {
    const { h, rows, key, stored, commit } = await stageNoteUpdate(t, mode);
    const answer = await commit();
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, {
      '@odata.context':
        h.server.origin + '/api/data/v9.2/$metadata#Microsoft.Dynamics.CRM.CommitAnnotationBlocksUploadResponse',
      AnnotationId: NOTE,
      FileSizeInBytes: 17,
    });
    await h.settle();
    assert.equal(h.store.tableRows('annotation').length, rows);
    const fields = 'annotationid,subject,documentbody,filename,mimetype,filesize,isdocument';
    const read = await h.call('GET', `annotations(${NOTE})?$select=${fields}`);
    assert.equal(read.status, 200);
    assert.deepEqual(
      fields.split(',').map((name) => read.json[name]),
      [NOTE, 'Invented note', b64('replacement bytes'), 'other.txt', 'text/plain', 17, true],
    );
    if (mode.storage) {
      assert.notEqual(stored().__blobkey, key);
      assert.deepEqual(await h.blobKeys(), [stored().__blobkey]);
      const blob = await h.provider.get(stored().__blobkey);
      assert.equal(await streamText(blob.body), 'replacement bytes');
    }
  });
}

// A table with a secured column, two rows sharing a code and a published rule matching on that code.
async function duplicatesServer(t, roles) {
  const state = emptyState();
  state.mappings.x_gadget = {
    logicalName: 'x_gadget',
    entitySet: 'x_gadgets',
    idColumn: 'x_gadgetid',
    nameColumn: 'x_name',
    userConfigured: true,
    relationships: {},
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_code: { dataverseType: 'nvarchar' },
      x_secret: { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } },
    },
  };
  state.tables.x_gadget = [
    { x_gadgetid: GADGET_A, x_name: 'a', x_code: 'same', x_secret: 'invented-secret-a' },
    { x_gadgetid: GADGET_B, x_name: 'b', x_code: 'same', x_secret: 'invented-secret-b' },
  ];
  state.tables.duplicaterule = [
    {
      duplicateruleid: RULE,
      name: 'Gadget code',
      baseentityname: 'x_gadget',
      matchingentityname: 'x_gadget',
      statecode: 1,
      statuscode: 2,
      excludeinactiverecords: false,
      iscasesensitive: false,
    },
  ];
  state.tables.duplicaterulecondition = [
    {
      duplicateruleconditionid: RULE_CONDITION,
      regardingobjectid: RULE,
      baseattributename: 'x_code',
      matchingattributename: 'x_code',
      operatorcode: 0,
      ignoreblankvalues: false,
    },
  ];
  const previous = process.env[SECRET_VAR];
  process.env[SECRET_VAR] = 'invented-loopback-secret';
  const store = await new DataStore({ state }).init();
  const api = await startDataverseApi({
    store,
    settings: dataverseSettings({
      enabled: true,
      applications: [{ appId: APP_ID, displayName: 'Invented client', secretEnvironmentVariable: SECRET_VAR, roles }],
    }),
    log: () => {},
  });
  ownedFixture(t).add(async () => {
    await api.close();
    if (previous === undefined) delete process.env[SECRET_VAR];
    else process.env[SECRET_VAR] = previous;
  });
  const token = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP_ID,
      client_secret: process.env[SECRET_VAR],
      scope: `${api.origin}/.default`,
    }),
  });
  const authorization = `Bearer ${(await token.json()).access_token}`;
  return async (path) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, { headers: { authorization } });
    return { status: response.status, json: await response.json() };
  };
}

const retrieveDuplicates = (entity) =>
  `RetrieveDuplicates(BusinessEntity=@b,MatchingEntityName='x_gadget',PagingInfo=@p)?@b=${encodeURIComponent(
    JSON.stringify({ '@odata.type': 'Microsoft.Dynamics.CRM.x_gadget', ...entity }),
  )}&@p=${encodeURIComponent(JSON.stringify({ PageNumber: 1, Count: 50 }))}`;

// @test-kind security: RetrieveDuplicates answers matching rows through column security, so a caller without read access to a secured column never sees its value
test('RetrieveDuplicates over HTTP leaves out a secured column the caller may not read', async (t) => {
  const customizer = await duplicatesServer(t, ['System Customizer']);
  const plain = await customizer(`x_gadgets(${GADGET_B})?$select=x_name,x_secret`);
  assert.equal(plain.status, 200);
  assert.equal(plain.json.x_secret, null, 'the plain read hides the secured value');
  for (const entity of [{ x_gadgetid: GADGET_A }, { x_code: 'same' }]) {
    const answer = await customizer(retrieveDuplicates(entity));
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    assert.ok(answer.json.value.length > 0, 'the duplicate is found');
    assert.ok(answer.json.value.some((row) => row.x_gadgetid === GADGET_B));
    for (const row of answer.json.value) assert.equal(row.x_secret ?? null, null);
    assert.doesNotMatch(JSON.stringify(answer.json), /invented-secret/);
  }
  // Control: an administrator reads the secured column through the same message.
  const admin = await duplicatesServer(t, ['System Administrator']);
  const answer = await admin(retrieveDuplicates({ x_gadgetid: GADGET_A }));
  assert.equal(answer.status, 200);
  assert.equal(answer.json.value.find((row) => row.x_gadgetid === GADGET_B).x_secret, 'invented-secret-b');
});

async function removeBasicPrivilege(store, removed) {
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const role = store.tableRows('role').find((row) => row.name === 'Basic User');
  const privilege = store.tableRows('privilege').find((row) => row.name === removed);
  await store.transact(() => {
    store.state.tables.roleprivileges = store.state.tables.roleprivileges.filter(
      (grant) => !(same(grant.roleid?.id, role.roleid) && same(grant.privilegeid?.id, privilege.privilegeid)),
    );
  });
}

// Two clients of one organization: an administrator, and a Basic User whose role lost one privilege.
async function twoClients(t, removed) {
  const previous = process.env[SECRET_VAR];
  process.env[SECRET_VAR] = 'invented-loopback-secret';
  const store = await new DataStore({ state: emptyState() }).init();
  const application = (appId, role) => ({
    appId,
    displayName: `Invented ${role}`,
    secretEnvironmentVariable: SECRET_VAR,
    roles: [role],
  });
  const api = await startDataverseApi({
    store,
    settings: dataverseSettings({
      enabled: true,
      applications: [application(APP_ID, 'System Administrator'), application(BASIC_APP_ID, 'Basic User')],
    }),
    log: () => {},
  });
  ownedFixture(t).add(async () => {
    await api.close();
    if (previous === undefined) delete process.env[SECRET_VAR];
    else process.env[SECRET_VAR] = previous;
  });
  await removeBasicPrivilege(store, removed);
  const signIn = async (appId) => {
    const answer = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: appId,
        client_secret: process.env[SECRET_VAR],
        scope: `${api.origin}/.default`,
      }),
    });
    const authorization = `Bearer ${(await answer.json()).access_token}`;
    return async (method, path, body, headers = {}) => {
      const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
        method,
        headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body && JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, json: text ? JSON.parse(text) : null };
    };
  };
  const userOf = (appId) => uuidV5(api.organizationId, `systemuser:app:${appId}`);
  return { store, basic: await signIn(BASIC_APP_ID), adminId: userOf(APP_ID) };
}

// @test-kind security: naming another owner requires the assign privilege when creating or replacing a note
test('a note block upload cannot give the note to another user without the assign privilege', async (t) => {
  const { store, basic, adminId } = await twoClients(t, 'prvAssignNote');
  const ordinary = await basic('POST', 'annotations', {
    subject: 'Invented note',
    'ownerid@odata.bind': `/systemusers(${adminId})`,
  });
  assert.equal(ordinary.status, 403);
  const bind = { 'ownerid@odata.bind': `/systemusers(${adminId})` };
  for (const [owner, status, count] of [
    [{ ownerid: { id: adminId, logical_name: 'systemuser' } }, 403, 0],
    [bind, 403, 0],
    [{}, 200, 1],
    [bind, 403, 1],
  ]) {
    const before = structuredClone(store.tableRows('annotation'));
    const Target = { '@odata.type': 'Microsoft.Dynamics.CRM.annotation', annotationid: NOTE, subject: 'Invented note' };
    const init = await basic('POST', 'InitializeAnnotationBlocksUpload', { Target });
    const FileContinuationToken = init.json.FileContinuationToken;
    const block = b64('block-0');
    await basic('POST', 'UploadBlock', { BlockId: block, BlockData: b64('text'), FileContinuationToken });
    const commit = await basic('POST', 'CommitAnnotationBlocksUpload', {
      Target: { ...Target, filename: 'a.txt', ...owner },
      BlockList: [block],
      FileContinuationToken,
    });
    assert.equal(commit.status, status, JSON.stringify(commit.json));
    assert.equal(store.tableRows('annotation').length, count);
    if (status === 403) assert.deepEqual(store.tableRows('annotation'), before);
  }
});

// @test-kind security: an answer kept for repeated definition reads does not skip the privilege a request's own header needs
test('a kept definition read still refuses a bypass header the caller may not send', async (t) => {
  const { basic } = await twoClients(t, 'prvAssignNote');
  const path = "EntityDefinitions(LogicalName='annotation')?$select=LogicalName";
  for (let read = 0; read < 7; read++) assert.equal((await basic('GET', path)).status, 200);
  const refused = await basic('GET', path, undefined, { 'MSCRM.BypassCustomPluginExecution': 'true' });
  assert.equal(refused.status, 403);
});

const batchError = (text) => /"error":\{"code":"([^"]+)","message":"([^"]*)"/.exec(text)?.slice(1);

// @test-kind security: deeply nested input is refused as a bounded error instead of exhausting the stack, and the server keeps answering
test('deeply nested $batch bodies, $expand options and sql statements answer bounded errors and the server keeps serving', async (t) => {
  const { send } = await start(t);
  const alive = async () => {
    const read = await send('GET', `x_items(${ITEM})?$select=x_name`);
    assert.equal(read.status, 200);
    assert.equal(read.json.x_name, 'alpha');
  };
  const arrays = '['.repeat(20_000) + ']'.repeat(20_000);
  for (const body of [JSON.parse(arrays), JSON.parse(`{"requests":${arrays}}`)]) {
    const answer = await send('POST', '$batch', body);
    assert.equal(answer.status, 400);
    assert.equal(answer.json.error.code, '0x80060888');
    await alive();
  }

  const batched = async (url) => {
    const answer = await send('POST', '$batch', { requests: [{ id: '1', method: 'GET', url }] });
    assert.ok(answer.status < 500, `the batch is answered, got ${answer.status}`);
    assert.match(answer.text, /HTTP\/1\.1 400 /);
    return batchError(answer.text);
  };
  let expand = 'x_parent';
  for (let level = 0; level < 2000; level++) expand = `x_parent($expand=${expand})`;
  assert.deepEqual(await batched(`x_items?$select=x_name&$expand=${expand}`), [
    '0x80060888',
    'Recursion depth exceeded allowed limit.',
  ]);
  await alive();

  const nestedTooDeeply = [
    '0x80040203',
    'Some part of your SQL statement is nested too deeply. Rewrite the query or break it up into smaller queries.',
  ];
  const where = 'SELECT x_name FROM x_item WHERE ';
  const brackets = await send(
    'GET',
    `x_items?sql=${encodeURIComponent(where + '('.repeat(3000) + "x_name = 'a'" + ')'.repeat(3000))}`,
  );
  assert.equal(brackets.status, 400);
  assert.deepEqual([brackets.json.error.code, brackets.json.error.message], nestedTooDeeply);
  await alive();
  // 3,000 terms do not fit a direct request line; a batch carries them.
  const terms = Array.from({ length: 3000 }, () => 'x_rank=1').join(' OR ');
  assert.deepEqual(await batched(`x_items?sql=${where}${terms}`), nestedTooDeeply);
  await alive();
  const unterminated = await send('GET', `x_items?sql=${encodeURIComponent(where + "x_name = 'a")}`);
  assert.ok([400, 500].includes(unterminated.status), `got ${unterminated.status}`);
  assert.equal(unterminated.json.error.message, 'Unexpected end of file occurred.');
  await alive();
});

// @test-kind contract: the column bag order is a permutation of the names it is given, whatever their number
test('columnBagOrder returns every one of 8,000 names exactly once', () => {
  const names = Array.from({ length: 8000 }, (_, index) => `x_column${index}`);
  const order = columnBagOrder(names, () => null);
  assert.equal(order.length, names.length);
  assert.equal(new Set(order).size, names.length);
  assert.deepEqual([...order].sort(), [...names].sort());
  const withoutVersion = columnBagOrder(names, () => null, { version: false });
  assert.deepEqual([...withoutVersion].sort(), [...names].sort());
});

// @test-kind security: a table name that is an Object.prototype member is looked up as an own name only and answers not found
test("RetrieveMaskedAttributesForEntity with EntityLogicalName 'constructor' answers 404", async (t) => {
  const { send } = await start(t);
  for (const name of ['constructor', '__proto__', 'toString']) {
    const answer = await send('GET', `RetrieveMaskedAttributesForEntity(EntityLogicalName='${name}')`);
    assert.equal(answer.status, 404, `${name}: ${answer.text}`);
    assert.equal(answer.json.error.code, '0x80040217');
  }
  const known = await send('GET', "RetrieveMaskedAttributesForEntity(EntityLogicalName='x_item')");
  assert.equal(known.status, 200);
  assert.deepEqual(known.json.AttributeLogicalNames, []);
});
