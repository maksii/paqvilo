// @test-kind contract+security: Paqvilo's local Blob connector, binary envelope and isolation on invented accounts.
// Action names and parameters from https://learn.microsoft.com/en-us/connectors/azureblob/. No hosted parity claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { connectionSettings } from '../lib/connector-runtime.mjs';
import { executeFlowDefinition, inspectFlowDefinition } from '../lib/flow-runtime.mjs';
import { closeProviders, composeProviders } from '../lib/organization-providers.mjs';
import { startAzuriteFake } from '../testing/azurite-fake.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const connectorId = 'shared_azureblob';
const dataset = 'examplefiles';
const connection = (parameters = {}) => ({
  provider: 'azure-blob',
  connector: connectorId,
  settings: { parameters: { account: dataset, container: 'uploads', storage: 'local', ...parameters } },
});
const binary = { '$content-type': 'image/png', $content: 'AP+A' };
const parameters = { folderPath: '/uploads/photos', name: 'Test one.png', body: binary };

async function organization(t, connections = { [connectorId]: connection() }) {
  const store = await new DataStore({ state: emptyState() }).init();
  const notes = [];
  const providers = await composeProviders({
    store,
    config: { connections: connectionSettings(connections) },
    diagnostic: (n) => notes.push(n),
  });
  ownedFixture(t).add(() => closeProviders(providers));
  const { connectors } = providers;
  const call = (operationId, params, connectionId = connectorId) =>
    connectors.invoke({
      connectorId,
      operationId,
      parameters: { dataset, ...params },
      connection: connectors.resolve({ connectorId, connectionId }),
    });
  return { connectors, store, call, notes, storage: providers.storage.forRoute('annotations') };
}

test('an imported flow resolves its deployment reference and returns the created bytes by blob id', async (t) => {
  const { connectors, store } = await organization(t, { deployed: connection() });
  store.state.tables.connectionreference = [{ connectionreferencelogicalname: 'blob-ref', connectionid: 'deployed' }];
  const connectionReferences = { files: { connection: { connectionReferenceLogicalName: 'blob-ref' } } };
  const action = (operationId, params) => ({
    type: 'OpenApiConnection',
    inputs: {
      host: { apiId: '/providers/Microsoft.PowerApps/apis/' + connectorId, connectionName: 'files', operationId },
      parameters: { dataset, ...params },
    },
  });
  const definition = {
    triggers: { request: { type: 'Request', kind: 'powerpages' } },
    actions: {
      upload: action('CreateFile_V2', { ...parameters, body: "@triggerBody()?['file']" }),
      download: {
        ...action('GetFileContent_V2', { id: "@body('upload')?['Id']" }),
        runAfter: { upload: ['Succeeded'] },
      },
      reply: { type: 'Response', inputs: { body: "@body('download')" }, runAfter: { download: ['Succeeded'] } },
    },
  };
  const contract = inspectFlowDefinition(definition, {}, { connectors, connectionReferences });
  assert.equal(contract.supported, true, contract.errors.join(' '));
  const answer = await executeFlowDefinition({
    definition,
    connectors,
    store,
    connectionReferences,
    input: { file: binary },
  });
  assert.deepEqual(answer, { status: 200, body: binary });
});

test('oversized initial flow state fails before the first file write and leaves any existing blob intact', async (t) => {
  const { connectors, store, call, notes } = await organization(t);
  const definition = {
    triggers: { request: { type: 'Request', kind: 'powerpages' } },
    actions: {
      upload: {
        type: 'OpenApiConnection',
        inputs: {
          host: { apiId: '/apis/' + connectorId, operationId: 'CreateFile_V2' },
          parameters: { dataset, ...parameters, body: "@triggerBody()?['file']" },
        },
      },
      done: { type: 'Response', inputs: { body: {} }, runAfter: { upload: ['Succeeded'] } },
    },
  };
  const execute = async (input, context) => executeFlowDefinition({ definition, connectors, store, input, context });
  const limit = { status: 413, code: 'LocalFlowLimit' };
  // Three MiB of bytes already take four MiB in base64 before the JSON wrapper.
  await assert.rejects(execute({ file: { $content: Buffer.alloc(3 * 1024 * 1024).toString('base64') } }), limit);
  await assert.rejects(
    execute({ file: 'portal', padding: 'x'.repeat(4 * 1024 * 1024) }, { boundedPortalInput: true }),
    limit,
  );
  assert.equal(notes.filter((n) => n.code === 'CONNECTOR_INVOKE').length, 0);
  assert.deepEqual((await call('ListFolder_V4', { id: '/uploads' })).body.value, []);
  assert.equal((await execute({ file: binary })).status, 200);
  await assert.rejects(execute({ file: 'replacement', label: 'Δ'.repeat(2 * 1024 * 1024) }), limit);
  const path = parameters.folderPath + '/' + parameters.name;
  assert.deepEqual((await call('GetFileContentByPath_V2', { path })).body, binary);
});

test('the same flow state limit still applies to action results when the initial state fits', async (t) => {
  const { connectors, store, call } = await organization(t);
  const { body } = await call('CreateFile_V2', { ...parameters, body: Buffer.alloc(4 * 1024 * 1024) });
  const definition = {
    triggers: { request: { type: 'Request', kind: 'powerpages' } },
    actions: {
      read: {
        type: 'OpenApiConnection',
        inputs: {
          host: { apiId: '/apis/' + connectorId, operationId: 'GetFileContent_V2' },
          parameters: { dataset, id: body.Id },
        },
      },
      done: { type: 'Response', inputs: { body: {} }, runAfter: { read: ['Succeeded'] } },
    },
  };
  await assert.rejects(async () => executeFlowDefinition({ definition, store, connectors, input: {} }), {
    status: 413,
    code: 'LocalFlowLimit',
  });
});

test('metadata, copy, conditional overwrite, update, content inference, case and folder listing', async (t) => {
  const { call } = await organization(t);
  const { body: entry } = await call('CreateFile_V2', parameters);
  assert.equal(entry.Name, parameters.name);
  assert.equal(entry.Path, '/uploads/photos/Test one.png');
  assert.equal(entry.Size, 3);
  assert.equal(entry.MediaType, 'image/png');
  assert.equal(entry.IsFolder, false);
  assert.deepEqual((await call('GetFileMetadata_V2', { id: entry.Id })).body, entry);
  assert.deepEqual((await call('GetFileMetadataByPath_V2', { path: entry.Path })).body, entry);
  const copy = { source: entry.Path, destination: entry.Path.toLowerCase() };
  const { body: second } = await call('CopyFile_V2', copy);
  assert.notEqual(second.Id, entry.Id);
  await assert.rejects(call('CopyFile_V2', copy), { status: 409 });
  await call('CopyFile_V2', { ...copy, overwrite: true });
  const changed = await call('UpdateFile_V2', { id: second.Id, body: 'hello', 'Content-Type': 'text/plain' });
  assert.notEqual(changed.body.ETag, second.ETag);
  const download = async (inferContentType) =>
    (await call('GetFileContentByPath_V2', { path: second.Path, inferContentType })).body;
  assert.deepEqual(await download(false), { '$content-type': 'text/plain', $content: 'aGVsbG8=' });
  assert.equal((await download(true))['$content-type'], 'image/png');
  const list = async (useFlatListing) => (await call('ListFolder_V4', { id: '/uploads/', useFlatListing })).body.value;
  const [folder] = await list(false);
  assert.equal(folder.IsFolder, true);
  assert.equal(folder.Path, '/uploads/photos');
  assert.deepEqual(
    (await list(true)).map((row) => row.Name),
    ['Test one.png', 'test one.png'],
  );
  assert.deepEqual((await call('GetFileContent_V2', { id: entry.Id })).body, binary);
  assert.equal((await call('DeleteFile_V2', { id: entry.Id })).statusCode, 204);
  await assert.rejects(call('GetFileContent_V2', { id: entry.Id }), { status: 404 });
  await assert.rejects(call('UpdateFile_V2', { id: entry.Id, body: binary }), { status: 412 });
  assert.equal((await list(true)).length, 1);
});

test('connection, account, container and storage boundaries hold before dispatch', async (t) => {
  const { call, storage, notes } = await organization(t, {
    [connectorId]: connection(),
    other: connection({ account: 'secondaccount' }),
  });
  await storage.put('annotations/protected', Buffer.from('private-data'));
  const { body: created } = await call('CreateFile_V2', {
    ...parameters,
    dataset: 'https://examplefiles.blob.core.windows.net/',
  });
  await assert.rejects(call('GetFileContent_V2', { id: created.Id, dataset: 'secondaccount' }, 'other'), {
    status: 404,
  });
  await assert.rejects(call('CreateFile_V2', { ...parameters, dataset: 'wrongaccount' }), { status: 403 });
  for (const path of [
    '/annotations/protected',
    '/uploads/../annotations/protected',
    '/uploads/test?private-data',
    'https://example.invalid/uploads/a',
    '/uploads//x',
  ]) {
    await assert.rejects(call('GetFileContentByPath_V2', { path }), { status: 400 });
  }
  await assert.rejects(call('CopyFile_V2', { source: 'https://example.invalid/x', destination: created.Path }), {
    status: 400,
  });
  await assert.rejects(call('GetFileContent_V2', { id: created.Id, extractSensitivityLabel: true }), { status: 501 });
  const invalid = [{ body: { $content: 'INVALID!' } }, { name: '../private-data' }, { 'Content-Type': 'x\r\ny' }];
  for (const fields of invalid)
    await assert.rejects(call('CreateFile_V2', { ...parameters, ...fields }), { status: 400 });
  assert.deepEqual((await call('GetFileContent_V2', { id: created.Id })).body, binary);
  assert.doesNotMatch(JSON.stringify(notes), /private-data|example\.invalid|wrongaccount|Test one/);
});

test('the provider is opt-in, credentials and invalid mappings are refused', async (t) => {
  const { connectors } = await organization(t, {});
  assert.equal(connectors.supports(connectorId, 'CreateFile_V2'), false);
  for (const bad of [
    { account: 'https://example.invalid' },
    { container: '..' },
    { storage: '../dir' },
    { unknown: 'x' },
  ]) {
    assert.throws(() => connectionSettings({ files: connection(bad) }), /azure-blob/);
  }
  assert.throws(
    () =>
      connectionSettings({
        files: { ...connection(), settings: { ...connection().settings, auth: { token: 'env:EXAMPLE' } } },
      }),
    /azure-blob/,
  );
});

test('two independent runtimes exchange a Unicode blob through a named loopback Azurite provider', async (t) => {
  const fake = await startAzuriteFake();
  ownedFixture(t).add(() => fake.close());
  async function host() {
    const providers = await composeProviders({
      store: await new DataStore({ state: emptyState() }).init(),
      env: { MOCK_STORAGE: fake.connectionString() },
      config: {
        providers: {
          storage: { files: { kind: 'azurite', container: 'localfiles', connectionString: 'env:MOCK_STORAGE' } },
        },
        connections: connectionSettings({ [connectorId]: connection({ storage: 'files' }) }),
      },
    });
    ownedFixture(t).add(() => closeProviders(providers));
    return (operationId, p) =>
      providers.connectors.invoke({
        connectorId,
        operationId,
        parameters: { dataset: 'AccountNameFromSettings', ...p },
      });
  }
  const write = await host();
  const read = await host();
  const { body } = await write('CreateFile_V2', { ...parameters, name: 'Δ.PNG' });
  assert.equal(body.Path, '/uploads/photos/Δ.PNG');
  const { value } = (await read('ListFolder_V4', { id: '/uploads/photos/' })).body;
  assert.equal(value.length, 1);
  assert.equal(value[0].Path, body.Path);
  assert.deepEqual((await read('GetFileContent_V2', { id: body.Id })).body, binary);
  assert.equal(fake.containers.get('localfiles').size, 1);
  const requests = fake.requests.length;
  await assert.rejects(read('GetFileContent_V2', { id: body.Id, dataset: 'https://remote.example.invalid/' }), {
    status: 403,
  });
  assert.equal(fake.requests.length, requests);
});

test('empty files round-trip and oversized updates fail without replacing the previous bytes', async (t) => {
  const { call } = await organization(t);
  const { body } = await call('CreateFile_V2', { ...parameters, body: '' });
  const id = body.Id;
  assert.equal(body.Size, 0);
  await assert.rejects(call('UpdateFile_V2', { id, body: 'a'.repeat(4 * 1024 * 1024 + 1) }), { status: 413 });
  assert.equal((await call('GetFileContent_V2', { id })).body.$content, '');
  await assert.rejects(call('ListFolder_V4', { id: '/uploads', nextPageMarker: 'sample' }), { status: 501 });
  await assert.rejects(organization(t, { [connectorId]: connection({ storage: 'missing' }) }), {
    code: 'ProviderUnavailable',
  });
});

test('root listing exposes only the configured logical container, even with multiple bindings', async (t) => {
  const { call } = await organization(t, { [connectorId]: connection(), other: connection({ container: 'archive' }) });
  const root = (await call('ListRootFolder_V4', {})).body.value;
  assert.deepEqual(
    root.map((item) => [item.Name, item.Path, item.IsFolder]),
    [['uploads', '/uploads', true]],
  );
  const archived = (await call('ListRootFolder_V4', {}, 'other')).body.value;
  assert.deepEqual(
    archived.map((item) => item.Name),
    ['archive'],
  );
  const contents = await call('ListFolder_V4', { id: root[0].Id });
  assert.deepEqual(contents.body.value, []);
  await assert.rejects(call('ListFolder_V4', { id: archived[0].Id }), { status: 400 });
});

test('an imported workflow puts only a blob path on Azure Queue Storage and a receiver uses it to download the bytes', async (t) => {
  const queue = 'shared_azurequeues';
  const { connectors, store, call } = await organization(t, {
    [connectorId]: connection(),
    [queue]: {
      provider: 'azure-queues',
      connector: queue,
      settings: { parameters: { account: dataset, queue: 'events' } },
    },
  });
  const queueParameters = { queueName: 'events', storageAccountName: dataset };
  const action = (id, operationId, parameters, after) => ({
    type: 'OpenApiConnection',
    inputs: { host: { apiId: '/apis/' + id, operationId }, parameters },
    ...(after ? { runAfter: { [after]: ['Succeeded'] } } : {}),
  });
  const definition = {
    triggers: { request: { type: 'Request', kind: 'powerpages' } },
    actions: {
      ensure: action(queue, 'PutQueue_V2', queueParameters),
      upload: action(connectorId, 'CreateFile_V2', { dataset, ...parameters }, 'ensure'),
      notify: action(queue, 'PutMessage_V2', { ...queueParameters, message: "@body('upload')?['Path']" }, 'upload'),
      done: { type: 'Response', inputs: { statusCode: 202, body: {} }, runAfter: { notify: ['Succeeded'] } },
    },
  };
  const answer = await executeFlowDefinition({ definition, connectors, store, input: {} });
  assert.equal(answer.status, 202);
  const result = await connectors.invoke({
    connectorId: queue,
    operationId: 'GetMessages_V2',
    parameters: queueParameters,
  });
  const [message] = result.body.QueueMessagesList.QueueMessage;
  assert.equal(message.MessageText, '/uploads/photos/Test one.png');
  assert.deepEqual((await call('GetFileContentByPath_V2', { path: message.MessageText })).body, binary);
});
test('unsupported action parameters cannot replace a blob', async (t) => {
  const { call } = await organization(t);
  const { body } = await call('CreateFile_V2', parameters);
  await assert.rejects(call('UpdateFile_V2', { id: body.Id, body: 'changed', unmapped: true }), { status: 400 });
  assert.deepEqual((await call('GetFileContent_V2', { id: body.Id })).body, binary);
});
