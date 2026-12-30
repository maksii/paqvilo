// @test-kind contract: the local Xrm.WebApi.execute translation onto the organization Web API, as this project defines it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { createFormClientRuntime, createWebApiExecute } from '../lib/model-driven/client-runtime.mjs';
import { createModelDrivenWebApi } from '../lib/dataverse-model-driven-webapi.mjs';
import { createModelDrivenHandler } from '../lib/model-driven/http.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const ENTITY =
  '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type><RequiredLevel>required</RequiredLevel><MaxLength>20</MaxLength></attribute></attributes></entity></EntityInfo></Entity>';

async function organizationFixture(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'xrm-execute-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedExecute</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/x_item/Entity.xml': ENTITY,
    'solution/customapis/x_Echo/customapi.xml':
      '<customapi uniquename="x_Echo"><bindingtype>0</bindingtype><isfunction>0</isfunction><name>x_Echo</name></customapi>',
  };
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const sim = await createSimulator({
    runtime: { kind: 'model-driven' },
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    watch: false,
    simulation: { level: 'dry-run' },
    dataverse: { enabled: false, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());
  const webApi = createModelDrivenWebApi({ organization: () => sim.organization });
  const principal = { principalId: uuidV5(sim.organization.organizationId, 'systemuser:SYSTEM'), kind: 'local-admin' };
  const host = {
    tables: { x_item: { entity: 'x_item', entitySet: 'x_items', idColumn: 'x_itemid' } },
    webApi: (request) => webApi({ ...request, principal, host: '127.0.0.1' }),
  };
  return { sim, host, xrm: createWebApiExecute(host), rows: () => sim.store.tableRows('x_item') };
}

const request = (metadata, values = {}) => Object.assign(Object.create({ getMetadata: () => metadata }), values);

test('Xrm.WebApi.execute runs functions, custom API actions and CRUD through the organization as the staff principal', async (t) => {
  const { sim, xrm, rows } = await organizationFixture(t);
  const whoAmI = await xrm.execute(
    request({ boundParameter: null, parameterTypes: {}, operationType: 1, operationName: 'WhoAmI' }),
  );
  assert.equal(whoAmI.ok, true);
  assert.equal(whoAmI.status, 200);
  assert.equal((await whoAmI.json()).UserId, uuidV5(sim.organization.organizationId, 'systemuser:SYSTEM'));
  const action = await xrm.execute(
    request({ boundParameter: null, parameterTypes: {}, operationType: 0, operationName: 'x_Echo' }),
  );
  assert.equal(action.ok, true);
  assert.equal(action.status, 204);
  const created = await xrm.execute(
    request(
      { boundParameter: null, parameterTypes: {}, operationType: 2, operationName: 'Create' },
      { etn: 'x_item', payload: { x_name: 'Invented' } },
    ),
  );
  assert.equal(created.status, 204);
  const id = rows().find((row) => row.x_name === 'Invented').x_itemid;
  const read = await xrm.execute(
    request(
      { boundParameter: null, parameterTypes: {}, operationType: 2, operationName: 'Retrieve' },
      { entityReference: { entityType: 'x_item', id: `{${id.toUpperCase()}}` }, columns: ['x_name'] },
    ),
  );
  assert.equal((await read.json()).x_name, 'Invented');
  await xrm.execute(
    request(
      { boundParameter: null, parameterTypes: {}, operationType: 2, operationName: 'Update' },
      { etn: 'x_item', id, payload: { x_name: 'Renamed' } },
    ),
  );
  assert.equal(rows().find((row) => row.x_itemid === id).x_name, 'Renamed');
  await xrm.execute(
    request(
      { boundParameter: null, parameterTypes: {}, operationType: 2, operationName: 'Delete' },
      { entityReference: { entityType: 'x_item', id } },
    ),
  );
  assert.equal(
    rows().some((row) => row.x_itemid === id),
    false,
  );
});

test('an unknown operation rejects with the organization error and a request without metadata is refused', async (t) => {
  const { xrm } = await organizationFixture(t);
  await assert.rejects(
    xrm.execute(
      request({ boundParameter: null, parameterTypes: {}, operationType: 0, operationName: 'x_NotDeclared' }),
    ),
    (error) => error.status === 404,
  );
  await assert.rejects(xrm.execute({}), /getMetadata/);
});

test('function parameters become aliases and executeMultiple runs a change set atomically', async (t) => {
  const { xrm, rows } = await organizationFixture(t);
  const http = xrm.toHttp(
    request(
      {
        boundParameter: null,
        operationType: 1,
        operationName: 'x_Lookup',
        parameterTypes: {
          Name: { typeName: 'Edm.String', structuralProperty: 1 },
          Target: { typeName: 'mscrm.x_item', structuralProperty: 5 },
        },
      },
      { Name: "O'Neil", Target: { entityType: 'x_item', id: '{77777777-7777-4777-8777-777777777777}' } },
    ),
  );
  assert.equal(http.method, 'GET');
  assert.equal(
    decodeURIComponent(http.path),
    '/api/data/v9.2/x_Lookup(Name=@p1,Target=@p2)?@p1=\'O\'\'Neil\'&@p2={"@odata.id":"x_items(77777777-7777-4777-8777-777777777777)"}',
  );
  const create = (name) =>
    request(
      { boundParameter: null, parameterTypes: {}, operationType: 2, operationName: 'Create' },
      { etn: 'x_item', payload: { x_name: name } },
    );
  const done = await xrm.executeMultiple([[create('First'), create('Second')]]);
  assert.deepEqual(
    done.map((item) => item.status),
    [204, 204],
  );
  assert.deepEqual(
    rows()
      .map((row) => row.x_name)
      .sort(),
    ['First', 'Second'],
  );
  // The second write exceeds the column length: the change set rolls back the first.
  // executeMultiple: the rejection carries the failing request's Dataverse error (code 0x80044331, its message).
  await assert.rejects(
    xrm.executeMultiple([[create('Third'), create('This name is far longer than twenty')]]),
    (error) => error.status === 400 && error.errorCode === 0x80044331 && /x_name/.test(error.message),
  );
  assert.deepEqual(
    rows()
      .map((row) => row.x_name)
      .sort(),
    ['First', 'Second'],
  );
});

test('the /_apps/api/webapi bridge validates the request and forwards the staff principal', async () => {
  const seen = [];
  const handler = createModelDrivenHandler({
    catalogue: () => ({ tables: {} }),
    data: {},
    csrf: () => 'token',
    json: (res, status, body) => {
      res.status = status;
      res.body = body;
    },
    readBody: async (req) => req.body,
    change: (fn) => fn(),
    principal: () => ({ principalId: '77777777-7777-4777-8777-777777777777', kind: 'staff' }),
    webApi: async (input) => {
      seen.push(input);
      return { status: 200, headers: {}, body: '{}' };
    },
  });
  const call = async (body) => {
    const res = { setHeader() {}, destroyed: false };
    await handler(
      { method: 'POST', headers: { 'x-sim-csrf': 'token', host: '127.0.0.1:1' }, body },
      res,
      new URL('http://127.0.0.1:1/_apps/api/webapi'),
    );
    return res;
  };
  assert.equal((await call({ method: 'GET', path: '/api/data/v9.2/WhoAmI' })).status, 200);
  assert.equal(seen[0].principal.principalId, '77777777-7777-4777-8777-777777777777');
  assert.equal((await call({ method: 'GET', path: '/_sim/api/state' })).status, 400);
  const unwired = createModelDrivenHandler({
    catalogue: () => ({}),
    data: {},
    csrf: () => 'token',
    json: (res, status, body) => {
      res.status = status;
      res.body = body;
    },
    readBody: async (req) => req.body,
    change: (fn) => fn(),
  });
  const res = { setHeader() {} };
  await unwired(
    { method: 'POST', headers: { 'x-sim-csrf': 'token' }, body: { method: 'GET', path: '/api/data/v9.2/WhoAmI' } },
    res,
    new URL('http://127.0.0.1:1/_apps/api/webapi'),
  );
  assert.equal(res.status, 501);
  assert.equal(res.body.error.code, 'WebApiExecuteUnavailable');
});

test('the app address answers Web API reads as the staff user and refuses writes through the session', async () => {
  const seen = [];
  const handler = createModelDrivenHandler({
    catalogue: () => ({ tables: {} }),
    data: {},
    csrf: () => 'token',
    json: (res, status, body) => {
      res.status = status;
      res.body = body;
    },
    readBody: async (req) => req.body,
    change: (fn) => fn(),
    principal: () => ({ principalId: '77777777-7777-4777-8777-777777777777', kind: 'staff' }),
    webApi: async (input) => {
      seen.push(input);
      return {
        status: 200,
        headers: { 'content-type': 'application/json', 'odata-version': '4.0' },
        body: '{"value":[]}',
      };
    },
  });
  const call = async (method, target) => {
    const res = {
      setHeader() {},
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(body) {
        this.payload = body;
      },
    };
    await handler(
      {
        method,
        headers: {
          host: '127.0.0.1:1',
          accept: 'application/json',
          cookie: 'ignored',
          referer: 'http://127.0.0.1:1/main.aspx?appid=x',
        },
      },
      res,
      new URL(`http://127.0.0.1:1${target}`),
    );
    return res;
  };
  const read = await call('GET', '/api/data/v9.2/EntityDefinitions?$select=LogicalName');
  assert.equal(read.status, 200);
  assert.equal(read.payload, '{"value":[]}');
  assert.equal(read.headers['odata-version'], '4.0');
  assert.deepEqual(seen[0], {
    method: 'GET',
    path: '/api/data/v9.2/EntityDefinitions?$select=LogicalName',
    headers: { accept: 'application/json' },
    principal: { principalId: '77777777-7777-4777-8777-777777777777', kind: 'staff' },
    host: '127.0.0.1:1',
  });
  const write = await call('POST', '/api/data/v9.2/x_items');
  assert.equal(write.status, 405);
  assert.equal(write.body.error.code, 'AppAddressReadOnly');
  assert.match(write.body.error.message, /accepts GET and HEAD only/);
  assert.equal(seen.length, 1, 'a write never reaches the Web API');
  // A portal page (or a request without the app page as its referrer) is not answered: the shared address stays a portal address.
  for (const referer of ['http://127.0.0.1:1/contact', undefined, 'http://other.example.test/main.aspx']) {
    const res = { setHeader() {} };
    assert.equal(
      await handler(
        { method: 'GET', headers: { host: '127.0.0.1:1', ...(referer ? { referer } : {}) } },
        res,
        new URL('http://127.0.0.1:1/api/data/v9.2/WhoAmI'),
      ),
      false,
      String(referer),
    );
  }
  assert.equal(seen.length, 1);
  // Without the in-process Web API the address is not claimed.
  const unwired = createModelDrivenHandler({
    catalogue: () => ({}),
    data: {},
    csrf: () => 'token',
    json() {},
    readBody: async () => null,
    change: (fn) => fn(),
  });
  assert.equal(
    await unwired(
      { method: 'GET', headers: {} },
      { setHeader() {} },
      new URL('http://127.0.0.1:1/api/data/v9.2/WhoAmI'),
    ),
    false,
  );
});

// @test-kind contract: a form script changes its own usersettings row through Xrm.WebApi.execute without the private table being imported.
test('Xrm.WebApi.execute retrieves and updates the caller usersettings row without an imported table', async (t) => {
  const { sim, xrm } = await organizationFixture(t);
  const system = uuidV5(sim.organization.organizationId, 'systemuser:SYSTEM');
  const crud = (operationName, values) =>
    xrm.execute(request({ boundParameter: null, parameterTypes: {}, operationType: 2, operationName }, values));
  const updated = await crud('Update', { etn: 'usersettings', id: `{${system}}`, payload: { localeid: 1031 } });
  assert.equal(updated.status, 204);
  const read = await crud('Retrieve', {
    entityReference: { entityType: 'usersettings', id: system },
    columns: ['localeid'],
  });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).localeid, 1031);
});

// @test-kind contract: the record methods reach only the caller's own usersettings row, through the same bridge as execute.
test('Xrm.WebApi.retrieveRecord and updateRecord reach the caller usersettings row and nothing else unimported', async (t) => {
  const { sim, host } = await organizationFixture(t);
  const system = uuidV5(sim.organization.organizationId, 'systemuser:SYSTEM');
  const record = { x_itemid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', x_name: 'Copper' };
  const requests = [];
  const { Xrm } = createFormClientRuntime({
    ...host,
    record,
    table: { entity: 'x_item', idColumn: 'x_itemid', nameColumn: 'x_name', fields: {} },
    form: { clientEvents: [] },
    extensions: { trusted: false },
    read: (name) => record[name],
    write: () => {},
    isDirty: () => false,
    controlNames: () => [],
    controlField: (name) => name,
    controlState: () => undefined,
    notification: () => {},
    // The shell's table API (model-driven/app.mjs) serves imported tables only.
    request: async (entity) => {
      requests.push(entity);
      throw new Error(`Table ${entity} is not imported.`);
    },
    environment: { location: { origin: 'http://127.0.0.1:1234', href: 'http://127.0.0.1:1234/main.aspx' } },
  });
  assert.deepEqual(await Xrm.WebApi.updateRecord('usersettings', `{${system.toUpperCase()}}`, { localeid: 1031 }), {
    id: `{${system.toUpperCase()}}`,
    entityType: 'usersettings',
  });
  const own = await Xrm.WebApi.online.retrieveRecord('usersettings', system, '?$select=localeid');
  assert.equal(own.localeid, 1031);
  await assert.rejects(
    Xrm.WebApi.retrieveRecord('usersettings', '77777777-7777-4777-8777-777777777777'),
    (error) => error.status === 403,
  );
  await assert.rejects(
    Xrm.WebApi.updateRecord('usersettings', '77777777-7777-4777-8777-777777777777', { localeid: 1033 }),
    (error) => error.status === 403,
  );
  await assert.rejects(
    Xrm.WebApi.updateRecord('usersettings', system, { secretvalue: 'x' }),
    (error) => error.status === 400,
  );
  await assert.rejects(Xrm.WebApi.updateRecord('usersettings', 'x)/systemusers(1', { localeid: 1033 }), /systemuserid/);
  assert.deepEqual(requests, []);
  // Other organization-served tables stay with the table API, which refuses them.
  await assert.rejects(Xrm.WebApi.updateRecord('systemuser', system, { firstname: 'x' }), /not imported/);
  await assert.rejects(Xrm.WebApi.retrieveRecord('systemuser', system), /not imported/);
  assert.deepEqual(requests, ['systemuser', 'systemuser']);
});
