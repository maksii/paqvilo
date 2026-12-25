// Hosted portal request shapes behind per-site observations: the JSON.NET gateway's routes, HEAD and option casing,
// write preconditions a gateway drops, the CDS method refusal, the table wording of create refusals, N:N unlinks of an
// absent link, file columns with a relationship of the same name, scope permissions without a relationship and the
// read cache key. Every fixture is invented; each test cites the capture it reproduces.
// @test-kind observation: paqvilo-developer webapi-contract-parity dec17-portal native runs of 2026-12-17 (demo runs a and b, spare configuration windows), cited per test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { webApiPolicy } from '../lib/webapi-policy.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = '66666666-6666-4666-8666-666666666601';
const ITEM = '66666666-6666-4666-8666-666666666602';
const TAG = '66666666-6666-4666-8666-666666666603';
const CONTACT = '66666666-6666-4666-8666-666666666604';
const ABSENT = '66666666-6666-4666-8666-666666666699';

const HOSTED = {
  webApiReadResponse: 'jsonnet-indented',
  webApiErrorDetails: 'odata-wrapper',
  webApiCdsErrorCode: 'cdscode',
  webApiWriteHeaders: 'ignored',
  webApiWriteResponse: 'portal-empty-204',
  webApiMutationPermissionText: 'table',
  webApiInnerError: 'all-errors',
};

async function portal(t, { observed = HOSTED, settings = [], permissions, extraMappings = {} } = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'webapi-hosted-shapes-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const rows = [
    ['Webapi/x_item/enabled', 'true'],
    ['Webapi/x_item/fields', 'x_name,x_doc'],
    ['Webapi/x_tag/enabled', 'true'],
    ['Webapi/x_tag/fields', 'x_name'],
    ['Webapi/error/innererror', 'true'],
    ...settings,
  ];
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${SITE}\nadx_name: Hosted shapes`);
  await fs.writeFile(
    path.join(dir, 'sitesetting.yml'),
    rows
      .map(
        ([name, value], index) =>
          `- adx_sitesettingid: 66666666-6666-4666-8666-6666666667${String(index).padStart(2, '0')}\n  adx_name: ${name}\n  adx_value: "${value}"`,
      )
      .join('\n'),
  );
  const initial = {
    version: 1,
    mappings: {
      x_item: {
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        nameColumn: 'x_name',
        fields: {
          x_name: { dataverseType: 'nvarchar' },
          x_doc: { dataverseType: 'file', MaxSizeInKB: 1 },
        },
        relationships: {
          // A file column also has its FileAttachment relationship, named as the column.
          x_doc: { entity: 'fileattachment', from: 'x_doc', to: 'fileattachmentid', many: false },
          x_item_tags: {
            entity: 'x_tag',
            from: 'x_itemid',
            to: 'x_tagid',
            many: true,
            intersect: { entity: 'x_item_tag', from: 'x_itemid', to: 'x_tagid' },
            schemaName: 'x_item_tags',
            type: 'many-to-many',
          },
        },
      },
      x_tag: { entitySet: 'x_tags', idColumn: 'x_tagid', nameColumn: 'x_name', fields: { x_name: {} } },
      x_item_tag: { entitySet: 'x_item_tags', idColumn: 'x_item_tagid', intersect: true },
      contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      fileattachment: { entitySet: 'fileattachments', idColumn: 'fileattachmentid', nameColumn: 'filename' },
      ...extraMappings,
    },
    tables: {
      x_item: [{ x_itemid: ITEM, x_name: 'Invented item' }],
      x_tag: [{ x_tagid: TAG, x_name: 'Invented tag' }],
      x_item_tag: [],
      contact: [{ contactid: CONTACT, fullname: 'Invented Visitor' }],
    },
    permissions: permissions ?? [
      {
        id: 'items',
        entity: 'x_item',
        scope: 'global',
        roles: ['Member'],
        operations: ['read', 'update', 'create', 'delete', 'append', 'appendTo'],
      },
      {
        id: 'tags',
        entity: 'x_tag',
        scope: 'global',
        roles: ['Member'],
        operations: ['read', 'append', 'appendTo'],
      },
    ],
    settings: { permissionMode: 'enforce' },
    simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
  };
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: dir,
      stateFile: path.join(dir, 'state.json'),
      initial,
      watch: false,
      observed: observed && { ...observed, evidence: 'Invented loopback fixture for the dec17-portal hosted shapes.' },
    }),
  );
  const { cookie } = signInHeaders(app, CONTACT, { roles: ['Member'] });
  const token = /value="([^"]+)"/.exec(
    await (await fetch(`${app.url}/_layout/tokenhtml`, { headers: { cookie } })).text(),
  )[1];
  const call = async (method, route, body, headers = {}) => {
    const response = await fetch(`${app.url}${route}`, {
      method,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      headers: {
        cookie,
        'x-requested-with': 'XMLHttpRequest',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(['GET', 'HEAD'].includes(method) ? {} : { __RequestVerificationToken: token }),
        ...headers,
      },
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON: HTML or empty.
    }
    return { status: response.status, text, json, headers: response.headers };
  };
  return { app, call };
}

// @test-kind observation: signed-in demo sl-dec21 sl-cache, repeated keyed read after a Dataverse update and a different projection
test('a site can serve an earlier keyed read after an external update, until the portal writes', async (t) => {
  const observed = { ...HOSTED, webApiReadCache: { seconds: 300, externalUpdates: 'stale' } };
  const { app, call } = await portal(t, { observed, settings: [['Webapi/x_item/fields', 'x_itemid,x_name,x_doc']] });
  const key = `/_api/x_items(${ITEM})`;
  const read = () => call('GET', key + '?$select=x_name');
  const first = await read();
  assert.equal(first.json.x_name, 'Invented item');
  await app.store.update('x_item', ITEM, { x_name: 'Outside' }, { admin: true });
  assert.equal((await read()).text, first.text);
  assert.equal((await call('GET', key + '?$select=x_itemid,x_name')).json.x_name, 'Outside');
  assert.equal((await call('PATCH', key, { x_name: 'Inside' })).status, 204);
  assert.equal((await read()).json.x_name, 'Inside');
});

// @test-kind contract: concurrent permission rechecks see the same cache candidate until it expires
test('overlapping keyed reads keep the original projection after an external update', async (t) => {
  const observed = { ...HOSTED, webApiReadCache: { seconds: 300, externalUpdates: 'stale' } };
  const { app, call } = await portal(t, { observed });
  const read = () => call('GET', `/_api/x_items(${ITEM})?$select=x_name`);
  const cached = await read();
  await app.store.update('x_item', ITEM, { x_name: 'Outside' }, { admin: true });
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const original = app.store.readOperation;
  app.store.readOperation = async (...args) => {
    app.store.readOperation = original;
    entered.resolve(true);
    await resume.promise;
    return original.apply(app.store, args);
  };
  const pending = read();
  let overlapping;
  try {
    assert.equal(await Promise.race([entered.promise, pending.then(() => false)]), true, 'permission recheck');
    overlapping = await read();
  } finally {
    resume.resolve();
  }
  const delayed = await pending;
  assert.equal(overlapping.text, cached.text);
  assert.equal(delayed.text, cached.text);
  assert.equal((await read()).text, cached.text);
});

// @test-kind contract: a stale-read observation never overrides the current visitor's permissions
test('stale keyed reads do not survive loss of access', async (t) => {
  const observed = { ...HOSTED, webApiReadCache: { seconds: 300, externalUpdates: 'stale' } };
  const { app, call } = await portal(t, { observed });
  const read = () => call('GET', `/_api/x_items(${ITEM})?$select=x_name`);
  assert.equal((await read()).status, 200);
  await app.store.transact(() => {
    app.store.state.permissions = [];
  });
  assert.equal((await read()).status, 403);
});

// dec17-portal write-upsert-create-by-patch and write-if-match-star-absent-row (demo runs a and b of two sessions): PATCH on
// an absent key, with and without If-Match: *, answered 404 9004010D and created no row.
test('a gateway that drops write preconditions answers PATCH on an absent key with 404 and creates nothing', async (t) => {
  const { app, call } = await portal(t);
  for (const headers of [{}, { 'If-Match': '*' }]) {
    const answer = await call('PATCH', `/_api/x_items(${ABSENT})`, { x_name: 'Upsert' }, headers);
    assert.equal(answer.status, 404, answer.text);
    assert.equal(answer.json.error.code, '9004010D');
  }
  assert.equal(app.store.tableRows('x_item').length, 1);
});

// dec17-portal read-if-none-match-current-etag-304 (demo runs a and b): the current ETag answered 200 with the record.
test('a gateway that drops write preconditions answers If-None-Match on a read with the record', async (t) => {
  const { call } = await portal(t);
  const first = await call('GET', `/_api/x_items(${ITEM})?$select=x_name`);
  const again = await call('GET', `/_api/x_items(${ITEM})?$select=x_name`, undefined, {
    'If-None-Match': first.json['@odata.etag'],
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.x_name, 'Invented item');
});

// dec17-portal route-trailing-slash, route-service-root:bare, route-entity-set-casing:prefix, route-function-whoami,
// query-option-casing:upper and method-head-entity (demo runs a and b of two sessions).
test('a JSON.NET portal routes hosted URL shapes as the hosted Web API does', async (t) => {
  const { call } = await portal(t);
  const slash = await call('GET', `/_api/x_items(${ITEM})/?$select=x_name`);
  assert.equal(slash.status, 200, slash.text);
  assert.equal(slash.json.x_name, 'Invented item');
  assert.equal((await call('GET', '/_api/x_items/?$select=x_name')).status, 200);
  const bare = await call('GET', '/_api');
  assert.deepEqual([bare.status, bare.json.error.code], [400, '9004010A']);
  const prefix = await call('GET', '/_API/x_items?$select=x_name');
  assert.deepEqual(prefix.json, {
    error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' },
  });
  assert.equal(prefix.status, 500);
  const whoAmI = await call('GET', '/_api/WhoAmI()');
  assert.deepEqual([whoAmI.status, whoAmI.json.error.message], [404, 'Resource not found for the segment WhoAmI.']);
  const bound = await call('POST', `/_api/x_items(${ITEM})/Microsoft.Dynamics.CRM.AddToQueue`, {});
  assert.deepEqual([bound.status, bound.json.error.code], [400, '9004010A']);
  const upper = await call('GET', '/_api/x_items?$SELECT=x_name&$Top=1');
  assert.equal(upper.status, 400);
  assert.equal(upper.json.error.code, '9004010B');
  assert.equal(upper.json.error.message, 'The $SELECT query parameter is not supported');
  const head = await call('HEAD', `/_api/x_items(${ITEM})?$select=x_name`);
  assert.equal(head.status, 406);
  assert.equal(head.text, '');
});

test('a site without the JSON.NET gateway keeps the local routes', async (t) => {
  const { call } = await portal(t, {
    observed: { webApiReadResponse: 'local' },
  });
  assert.equal((await call('GET', `/_api/x_items(${ITEM})/?$select=x_name`)).status, 404);
});

// dec17-portal method-head-entity and method-options, and a later HEAD of a row on another site (two runs each): every
// recorded hosted site answers 406, so no site setting selects it.
test('HEAD and OPTIONS of a published table answer 406 without a site observation', async (t) => {
  const { call } = await portal(t, { observed: null });
  for (const method of ['HEAD', 'OPTIONS'])
    for (const route of [`/_api/x_items(${ITEM})?$select=x_name`, '/_api/x_items']) {
      const answer = await call(method, route);
      assert.equal(answer.status, 406, `${method} ${route}`);
      assert.equal(answer.text, '', `${method} ${route}`);
      assert.equal(answer.headers.get('content-length'), '0', `${method} ${route}`);
      assert.equal(answer.headers.get('content-type'), null, `${method} ${route}`);
    }
});

// @test-kind unproven: HEAD and OPTIONS of an address that names no table were not recorded
test('the service documents keep their answers on a site without the JSON.NET gateway', async (t) => {
  const { call } = await portal(t, {
    observed: { webApiReadResponse: 'local' },
  });
  for (const route of ['/_api/$metadata', "/_api/EntityDefinitions(LogicalName='x_item')"])
    for (const method of ['HEAD', 'OPTIONS'])
      assert.notEqual((await call(method, route)).status, 406, `${method} ${route}`);
});

// dec17-portal method-put-entity, method-delete-collection and method-post-entity-key (demo runs a and b of two sessions).
test('an unmapped method answers the platform refusal in the CDS envelope on an OData wrapper site', async (t) => {
  const { call } = await portal(t);
  const put = await call('PUT', `/_api/x_items(${ITEM})`, { x_name: 'x' });
  assert.equal(put.status, 405);
  assert.equal(
    put.text,
    JSON.stringify({
      error: {
        code: '9004010D',
        message: 'Common Data Service error occurred.',
        cdscode: '0x80060888',
        innererror: { code: '0x80060888', message: 'Operation not supported on x_item' },
      },
    }),
  );
  const collection = await call('DELETE', '/_api/x_items');
  assert.equal(collection.status, 405);
  assert.deepEqual(collection.json.error.innererror, {
    code: '',
    message: "The requested resource does not support http method 'DELETE'.",
  });
  assert.equal(collection.json.error.cdscode, '');
  const post = await call('POST', `/_api/x_items(${ITEM})`, { x_name: 'x' });
  assert.equal(
    post.json.error.innererror.message,
    'Unmapped Request found, PathTemplate:~/entityset/key, HttpVerb:POST',
  );
});

// dec17-portal activity-create-regarding-bind after.a and after.b: a create without the Create privilege.
test('the table wording of permission refusals also names a refused create', async (t) => {
  const { call } = await portal(t, {
    permissions: [{ id: 'read', entity: 'x_item', scope: 'global', roles: ['Member'], operations: ['read'] }],
  });
  const answer = await call('POST', '/_api/x_items', { x_name: 'Refused' });
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.json.error, {
    code: '90040103',
    message: 'You don’t have permission to create records for x_item table.',
    innererror: {
      code: '90040103',
      message: 'You don’t have permission to create records for x_item table.',
      type: 'EntityPermissionCreateIsMissing',
    },
  });
});

// dec17-portal ref-nn-associate-disassociate before phase (three runs): an unlisted N:N navigation, no link to remove.
// An existing link: online-behaviour-parity list-bh-notelinks standard-plain, states s0 to s4 (2026-12-25, two runs).
test('a DELETE $ref of an N:N link asks no column list, whether the link exists or not', async (t) => {
  const { app, call } = await portal(t);
  const route = `/_api/x_items(${ITEM})/x_item_tags(${TAG})/$ref`;
  assert.equal((await call('DELETE', route)).status, 204);
  await app.store.transact(() => {
    app.store.state.tables.x_item_tag.push({ x_item_tagid: ABSENT, x_itemid: ITEM, x_tagid: TAG });
  });
  const linked = await call('DELETE', route);
  assert.equal(linked.status, 204, linked.text);
  assert.equal(app.store.tableRows('x_item_tag').length, 0);
});

// dec17-portal file-column-delete after.a and after.b (spare): PUT and DELETE on a listed file column answered 204, and the
// download sent cache-control no-cache.
test('a file column write addresses the column even with a relationship of the same name', async (t) => {
  const { call } = await portal(t, { observed: { ...HOSTED, webApiFileDownload: 'portal-range' } });
  const put = await call('PUT', `/_api/x_items(${ITEM})/x_doc`, 'bytes', {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'invented.txt',
  });
  assert.equal(put.status, 204, put.text);
  const read = await call('GET', `/_api/x_items(${ITEM})/x_doc/$value`);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.text, 'bytes');
  assert.equal(read.headers.get('cache-control'), 'no-cache');
  assert.equal(read.headers.get('content-length'), '5');
  assert.equal((await call('DELETE', `/_api/x_items(${ITEM})/x_doc`)).status, 204);
});

// dec17-portal scope-self-and-account account.a and account.b (spare): an Account scope permission without a
// relationship name answered 500 9004010A for collection and keyed reads.
test('a read granted only by a scope permission without a relationship answers 500 9004010A', async (t) => {
  const { call } = await portal(t, {
    // The form an exported Account permission without a relationship name loads as (permissions.mjs).
    permissions: [
      {
        id: 'scoped',
        entity: 'x_item',
        scope: 'account',
        roles: ['Member'],
        operations: ['read'],
        enabled: false,
        disabledCode: 'PERMISSION_RELATIONSHIP_UNRESOLVED',
      },
    ],
  });
  for (const route of ['/_api/x_items?$select=x_name', `/_api/x_items(${ITEM})?$select=x_name`]) {
    const answer = await call('GET', route);
    assert.equal(answer.status, 500, route + ' ' + answer.text);
    assert.deepEqual(answer.json.error, {
      code: '9004010A',
      message: 'An unexpected error occurred while processing the request',
    });
  }
});

// dec17-portal prefer-include-annotations-distinct (demo runs a and b): a repeated URL kept its first read's annotations.
test('the observed read cache answers a repeated URL whatever its include-annotations preference', async (t) => {
  const { call } = await portal(t, { observed: { ...HOSTED, webApiReadCache: { seconds: 195 } } });
  const route = `/_api/x_items?$select=x_name&$filter=x_name eq 'Invented item'`;
  const formatted = await call('GET', route, undefined, {
    Prefer: 'odata.include-annotations="OData.Community.Display.V1.FormattedValue"',
  });
  const star = await call('GET', route, undefined, { Prefer: 'odata.include-annotations="*"' });
  assert.equal(formatted.status, 200);
  assert.equal(star.text, formatted.text);
  assert.match(star.text, /\r\n {2}"value"/, 'the cached answer keeps its indented text');
});

// dec17-portal settings-use-fields-from-view after.a and after.b (spare): with UseFieldsFromView the key in $filter was
// refused naming the key, while the view's columns were served. An explicit list without the key answers the same 403
// 90040101 (recorded live 2026-12-23, two runs).
test('with the view columns a $filter on an unlisted primary key is refused naming the key', async (t) => {
  const { app } = await portal(t);
  const policyFor = (fromView) =>
    webApiPolicy(
      {
        ...app.portal,
        settings: {
          ...app.portal.settings,
          ...(fromView ? { 'Webapi/x_item/UseFieldsFromView': 'true' } : {}),
        },
        webApiViews: [{ entity: 'x_item', name: 'Power Pages Web API Columns', fields: [{ name: 'x_name' }] }],
      },
      app.store,
      'x_item',
    );
  const query = new URLSearchParams({ $select: 'x_name', $filter: `x_itemid eq ${ITEM}` });
  for (const fromView of [true, false])
    assert.throws(
      () => policyFor(fromView).assertQuery(query),
      (error) =>
        error.status === 403 && error.message === 'Attribute x_itemid in table x_item is not enabled for Web Api.',
    );
});

// dec17-portal serverlogic-get, serverlogic-post-body and serverlogic-unknown-and-unmapped-method (demo runs a and b): the
// hosted server logic envelope, its quotation marks written as \u0022 and its cache headers.
async function hostedLogic(t, code, name = 'invented') {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'webapi-hosted-logic-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const role = '66666666-6666-4666-8666-666666666650';
  const files = {
    'website.yml': `adx_websiteid: ${SITE}\nadx_name: Hosted logic`,
    'Runner.webrole.yml': `adx_webroleid: ${role}\nadx_name: Runner`,
    'invented.serverlogic.yml': `adx_serverlogicid: 66666666-6666-4666-8666-666666666651\nadx_name: ${name}\nadx_serverlogic_adx_webrole:\n- ${role}`,
    'invented.js': code,
  };
  for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(dir, name), body);
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: dir,
      stateFile: path.join(dir, 'state.json'),
      watch: false,
      observed: { ...HOSTED, serverLogicResponse: 'hosted', evidence: 'Invented loopback fixture (dec17-portal).' },
      initial: {
        version: 1,
        tables: {},
        mappings: {},
        permissions: [],
        settings: { permissionMode: 'enforce' },
        simulator: {
          mode: 'local',
          pageMode: 'local',
          endpoints: [],
          operations: { 'server-logic:66666666-6666-4666-8666-666666666651': { mode: 'exported' } },
          identityScope: 'configured',
          identity: { id: 'person', roles: ['Runner'], roleSource: 'override' },
        },
      },
    }),
  );
  const send = (method, name, headers = {}, body) =>
    fetch(`${app.url}/_api/serverlogics/${name}`, {
      method,
      headers: { 'x-requested-with': 'XMLHttpRequest', 'content-type': 'application/json', ...headers },
      body,
    });
  const token = { __RequestVerificationToken: app.csrf };
  return { send, token };
}

test('the hosted server logic envelope wraps the result, an unknown name, a missing method and a refused token', async (t) => {
  const { send, token } = await hostedLogic(
    t,
    'function get(){return JSON.stringify({ok:true,size:2});}function post(){return JSON.stringify({seen:JSON.parse(Server.Context.Body).value});}',
  );
  const get = await send('GET', 'invented');
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  assert.equal(get.headers.get('pragma'), 'no-cache');
  assert.equal(get.headers.get('expires'), '-1');
  const text = await get.text();
  assert.match(
    text,
    /^\{"requestId":"[0-9a-f-]{36}","success":true,"data":"\{\\u0022ok\\u0022:true,\\u0022size\\u0022:2\}","serverLogicName":"invented"\}$/,
  );
  const post = await send('POST', 'invented', token, JSON.stringify({ value: 7 }));
  assert.equal(post.status, 200);
  assert.deepEqual(JSON.parse((await post.json()).data), { seen: 7 });
  const unknown = await send('GET', 'absent');
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error, 'Server Logic not found in Dataverse');
  const missing = await send('DELETE', 'invented', token);
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error, 'Exception occurred while processing this request');
  const refused = await send('POST', 'invented', {}, '{}');
  assert.equal(refused.status, 401);
  const envelope = await refused.json();
  assert.equal(envelope.success, false);
  assert.equal(envelope.requestId, undefined);
  assert.equal(JSON.parse(envelope.error).error.code, '90040107');
});

// dec17-portal bind-absolute-portal-url:foreign (demo runs a and b): an @odata.bind to another host reached Dataverse and
// was refused as a payload error naming the service root, 400 with cdscode 0x80048d19.
test('an @odata.bind to another host answers the payload refusal on an OData wrapper site', async (t) => {
  const { app, call } = await portal(t, { observed: { ...HOSTED, webApiReferenceErrors: 'unexpected' } });
  const foreign = `https://elsewhere.invalid/_api/x_tags(${TAG})`;
  const answer = await call('PATCH', `/_api/x_items(${ITEM})`, { 'x_item_tags@odata.bind': [foreign] });
  assert.equal(answer.status, 400, answer.text);
  assert.equal(answer.json.error.code, '9004010D');
  assert.equal(answer.json.error.cdscode, '0x80048d19');
  assert.match(
    answer.json.error.innererror.message,
    new RegExp(
      `AbsoluteUri - ${RegExp.escape(foreign)} should contain ServiceRouteUri - ${RegExp.escape(app.url)}/api/data/v9\\.1`,
    ),
  );
});

// dec17-portal prefer-include-annotations-* (demo runs a and b, nine reads each): a whole money amount (creditlimit 1000)
// was written as 1000.0 by the indented JSON.NET gateway; other numbers keep their form.
test('a JSON.NET portal writes a whole money amount as a double', async (t) => {
  const DEAL = '66666666-6666-4666-8666-666666666660';
  const { app, call } = await portal(t, {
    settings: [
      ['Webapi/x_deal/enabled', 'true'],
      ['Webapi/x_deal/fields', 'x_name,x_limit,x_rank'],
    ],
    permissions: [{ id: 'deals', entity: 'x_deal', scope: 'global', roles: ['Member'], operations: ['read'] }],
    extraMappings: {
      x_deal: {
        entitySet: 'x_deals',
        idColumn: 'x_dealid',
        nameColumn: 'x_name',
        fields: { x_name: {}, x_limit: { dataverseType: 'money' }, x_rank: { dataverseType: 'int' } },
      },
    },
  });
  await app.store.transact(() => {
    app.store.state.tables.x_deal = [{ x_dealid: DEAL, x_name: 'Invented deal', x_limit: 1000, x_rank: 3 }];
  });
  const answer = await call('GET', `/_api/x_deals(${DEAL})?$select=x_limit,x_rank`);
  assert.equal(answer.status, 200, answer.text);
  assert.match(answer.text, /"x_limit": 1000\.0,/);
  assert.match(answer.text, /"x_rank": 3\r\n/);
});

// @test-kind observation: 2026-12-21 demo Server Logic HTTP captures (webapi-contract-parity sl-dec21, two runs).
test('hosted Server Logic retains path suffixes, query groups and the requested name in the wire envelope', async (t) => {
  const { send, token } = await hostedLogic(
    t,
    `function get(){return Server.Context.QueryParameters.label || '';}
 function post(){return Server.Context.Body;}function put(){throw new Error('private detail');}
 function patch(){return JSON.stringify({ok:false});}function del(){return 'done';}`,
  );
  const emoji = '🙂';
  const marker = '€ & + <>' + String.fromCharCode(96, 34, 39) + emoji;
  const r = await send('GET', 'INVENTED?label=' + encodeURIComponent(marker) + '&label=&label=last');
  assert.equal(r.status, 200);
  const raw = await r.text();
  assert.equal(JSON.parse(raw).data, marker + ',,last');
  assert.equal(JSON.parse(raw).serverLogicName, 'INVENTED');
  assert.ok(raw.includes(String.raw`\u20AC \u0026 \u002B \u003C\u003E\u0060\u0022\u0027\uD83D\uDE42,,last`), raw);
  const post = await send('POST', 'invented', token, JSON.stringify({ marker }));
  assert.deepEqual(JSON.parse((await post.json()).data), { marker });
  for (const path of ['invented/', 'invented/path']) {
    const missing = await send('GET', path);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).serverLogicName, path);
  }
  const empty = await send('GET', '');
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).serverLogicName, undefined);
  const thrown = await send('PUT', 'invented', token, '{}');
  assert.equal(thrown.status, 400);
  assert.equal((await thrown.json()).error, 'Exception occurred while processing this request');
  const returned = await send('PATCH', 'invented', token, '{}');
  assert.equal(returned.status, 200);
  const answer = await returned.json();
  assert.equal(answer.success, true);
  assert.deepEqual(JSON.parse(answer.data), { ok: false });
  assert.equal((await (await send('DELETE', 'invented', token)).json()).data, 'done');
});

// @test-kind compatibility: https://olashyn.dev/server-logic-the-good-the-bad-the-ugly/ reports working subpaths despite PAC download limitations.
test('hosted Server Logic resolves the full nested name when exported', async (t) => {
  const { send } = await hostedLogic(t, "function get(){return 'nested';}", 'orders/details');
  assert.equal((await (await send('GET', 'orders/details')).json()).data, 'nested');
});

// @test-kind observation: demo sl-dec21 syntax and verb probes, 2026-12-21
test('hosted Server Logic rejects anonymous function expressions but accepts arrows and named helpers', async (t) => {
  const rejected = await hostedLogic(t, 'function get(){return [2].map(function (x){return x+1;});}');
  const failure = await rejected.send('GET', 'invented');
  assert.equal(failure.status, 400);
  assert.equal((await failure.json()).error, 'Exception occurred while processing this request');
  const allowed = await hostedLogic(
    t,
    'function get(){const plus=function named(x){return x+1;};return JSON.stringify([2].map(x=>plus(x)));}',
  );
  assert.equal((await (await allowed.send('GET', 'invented')).json()).data, '[3]');
});
