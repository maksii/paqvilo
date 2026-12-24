// @test-kind contract: Paqvilo's portal services (sign-in tokens, ads, polls) are designed simulator runtime behaviour; the per-test kinds below override it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerify } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { handleODataFeed, odataFeeds } from '../lib/odata-feeds.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = '8c3d9b2a-7c3e-4a5b-9d6e-1a2b3c4d5e6f';
const CONTACT = 'c3000000-0000-4000-8000-000000000001';
const AD = 'ad000000-0000-4000-8000-000000000001';
const AD_PLACEMENT = 'ad000000-0000-4000-8000-000000000002';
const POLL = 'b0000000-0000-4000-8000-000000000001';
const POLL_PLACEMENT = 'b0000000-0000-4000-8000-000000000002';

async function servicesFixture(t, settings = []) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'platform-services-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'website.yml': `adx_websiteid: ${SITE}\nadx_name: Services`,
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'sitesetting.yml':
      settings
        .map(
          ([name, value], index) =>
            `- adx_sitesettingid: 5e000000-0000-4000-8000-00000000000${index}\n  adx_name: ${name}\n  adx_value: "${value}"`,
        )
        .join('\n') || '[]',
    'ad.yml': `- adx_adid: ${AD}\n  adx_name: Banner\n  adx_copy: <p>Local ad copy</p>\n  adx_url: ~/news/`,
    'adplacement.yml': `- adx_adplacementid: ${AD_PLACEMENT}\n  adx_name: Sidebar\n  adx_adplacement_ad:\n  - ${AD}`,
    'polls/sample/Sample.poll.yml': `adx_pollid: ${POLL}\nadx_name: Sample\nadx_question: Which option?\nadx_active: true\nadx_submitbuttonlabel: Vote`,
    'polls/sample/Sample.poll.polloption.yml': `- adx_polloptionid: b0000000-0000-4000-8000-000000000003\n  adx_name: First\n  adx_answer: First\n  adx_pollid: ${POLL}`,
    'poll-placements/Sidebar.pollplacement.yml': `adx_pollplacementid: ${POLL_PLACEMENT}\nadx_name: Sidebar\nadx_pollplacement_poll:\n- ${POLL}`,
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  const initial = {
    version: 1,
    mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
    tables: {
      contact: [
        {
          contactid: CONTACT,
          fullname: 'Ada Lovelace',
          firstname: 'Ada',
          lastname: 'Lovelace',
          emailaddress1: 'ada@example.test',
        },
      ],
    },
    permissions: [],
    settings: { permissionMode: 'enforce' },
    simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: { origin: null }, endpoints: [] },
  };
  const app = await createSimulator({ sourceDir: dir, stateFile: path.join(dir, 'state.json'), initial, watch: false });
  ownedFixture(t).add(() => app.close());
  return { app, session: signInHeaders(app, CONTACT, { roles: ['Authenticated Users'] }) };
}

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

test('the implicit grant token endpoint issues a signed ID token for the signed-in contact', async (t) => {
  const { app, session } = await servicesFixture(t, [
    ['ImplicitGrantFlow/RegisteredClientId', 'local-api;other-client'],
    ['ImplicitGrantFlow/TokenExpirationTime', '30'],
  ]);
  const key = await (await fetch(`${app.url}/_services/auth/publickey`)).text();
  assert.match(key, /^-----BEGIN PUBLIC KEY-----/);
  const response = await fetch(`${app.url}/_services/auth/token?client_id=local-api&nonce=n-1&state=s-1`, {
    method: 'POST',
    headers: session,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('state'), 's-1');
  assert.equal(response.headers.get('expires_in'), '60', '30 seconds is clamped to the 1 minute minimum');
  const token = await response.text();
  const [header, payload, signature] = token.split('.');
  assert.deepEqual(decode(header), { typ: 'JWT', alg: 'RS256', nonce: 'n-1' });
  assert.equal(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(key, signature, 'base64url'), true);
  const claims = decode(payload);
  assert.deepEqual(
    [
      claims.sub,
      claims.given_name,
      claims.family_name,
      claims.email,
      claims.aud,
      claims.appid,
      claims.exp - claims.iat,
      claims.iss,
    ],
    [CONTACT, 'Ada', 'Lovelace', 'ada@example.test', 'local-api', 'local-api', 60, new URL(app.url).host],
  );
  assert.equal(claims.nonce, undefined, 'Power Pages signs the nonce in the protected header');
  // Unregistered client ids are refused with the documented error document.
  const refused = await fetch(`${app.url}/_services/auth/token?client_id=unknown`, {
    method: 'POST',
    headers: session,
  });
  assert.equal(refused.status, 400);
  const error = await refused.json();
  assert.equal(error.ErrorId, 'PortalSTS0001');
  assert.deepEqual(Object.keys(error), ['ErrorId', 'ErrorMessage', 'Timestamp', 'CorrelationId']);
  // Anonymous AJAX calls get the cookie-authentication 401 envelope; navigations go to sign-in.
  const anonymous = await fetch(`${app.url}/_services/auth/token`, {
    method: 'POST',
    headers: { 'x-requested-with': 'XMLHttpRequest' },
  });
  assert.equal(anonymous.status, 200);
  const responded = JSON.parse(anonymous.headers.get('x-responded-json'));
  assert.equal(responded.status, 401);
  assert.match(responded.headers.location, /\/SignIn\?ReturnUrl=%2F_services%2Fauth%2Ftoken$/);
  const redirect = await fetch(`${app.url}/_services/auth/token`, { method: 'POST', redirect: 'manual' });
  assert.equal(redirect.status, 302);
});

// @test-kind observation: the portal user token of a signed-in contact, two live runs on one site (paqvilo-developer list-aj-webapi RESULTS.md W10): claims and their order, header, lifetime, cache header, no anti-forgery token asked for, GET 404 without a body
test('the portal user token carries the recorded claims of the signed-in contact', async (t) => {
  const { app, session } = await servicesFixture(t);
  const address = `${app.url}/_services/auth/portalusertoken`;
  const issue = async (target, headers) => {
    const response = await fetch(target, { method: 'POST', headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/jwt; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'private, no-cache, no-store, must-revalidate');
    const [header, payload, signature] = (await response.text()).split('.');
    const key = await (await fetch(`${new URL(target).origin}/_services/auth/publickey`)).text();
    assert.equal(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(key, signature, 'base64url'), true);
    assert.deepEqual(decode(header), { typ: 'JWT', alg: 'RS256', nonce: '' });
    return decode(payload);
  };
  const claims = await issue(address, session);
  assert.deepEqual(Object.keys(claims), [
    ...['sub', 'preferred_username', 'phone_number', 'given_name', 'family_name', 'email', 'oid', 'name', 'userid'],
    ...['aud', 'appid', 'tid', 'scp', 'iat', 'nbf', 'exp', 'iss'],
  ]);
  const { sub, phone_number, given_name, family_name, email, oid, name, iss } = claims;
  assert.deepEqual(
    [sub, phone_number, given_name, family_name, email, oid, name, iss],
    [CONTACT, '', 'Ada', 'Lovelace', 'ada@example.test', CONTACT, 'Ada Lovelace', new URL(app.url).host],
  );
  const guid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
  for (const claim of ['preferred_username', 'aud', 'tid', 'scp']) {
    assert.match(claims[claim], guid, claim);
    assert.ok(![CONTACT, SITE, '00000000-0000-0000-0000-000000000000'].includes(claims[claim]), claim);
  }
  assert.equal(claims.appid, claims.aud);
  assert.doesNotMatch(claims.userid, guid);
  assert.equal(claims.exp - claims.nbf, 3600);
  assert.ok([0, 1].includes(claims.nbf - claims.iat));
  const read = await fetch(address, { headers: session });
  assert.deepEqual([read.status, await read.text()], [404, '']);

  // The values Mirage invents stay the same for the project.
  const again = await servicesFixture(t);
  const later = await issue(`${again.app.url}/_services/auth/portalusertoken`, again.session);
  const times = { iat: 0, nbf: 0, exp: 0, iss: '' };
  assert.deepEqual({ ...later, ...times }, { ...claims, ...times });
});

// @test-kind security: the portal user token names the signed-in contact, so a page of another site must not get one, and a signed-out visitor's names nobody
test('the portal user token is refused to other sites and names nobody signed out', async (t) => {
  const { app, session } = await servicesFixture(t);
  const address = `${app.url}/_services/auth/portalusertoken`;
  for (const foreign of [{ origin: 'https://contoso.example' }, { 'sec-fetch-site': 'cross-site' }]) {
    const refused = await fetch(address, { method: 'POST', headers: { ...session, ...foreign } });
    assert.equal(refused.status, 403, JSON.stringify(foreign));
    assert.doesNotMatch(refused.headers.get('content-type') ?? '', /jwt/);
    assert.doesNotMatch(await refused.text(), /eyJ/);
  }
  const anonymous = await fetch(address, { method: 'POST' });
  assert.equal(anonymous.status, 200);
  assert.deepEqual(Object.keys(decode((await anonymous.text()).split('.')[1])), ['iat', 'nbf', 'exp', 'iss']);
});

// @test-kind contract+observation: the portal token endpoint accepts the documented implicit token response type and rejects other explicit types with the id hosted session F4 answered response_type=code with (paqvilo-developer hosted-f4 implicit runs a and b).
test('the implicit grant endpoint validates the requested response type', async (t) => {
  const { app, session } = await servicesFixture(t);
  const route = app.url + '/_services/auth/token';
  const issue = (query = '', fields) =>
    fetch(route + query, {
      method: 'POST',
      headers: session,
      ...(fields && { body: new URLSearchParams(fields) }),
    });

  for (const response of [
    await issue('?response_type=code'),
    await issue('?response_type='),
    await issue('', { response_type: 'id_token' }),
  ]) {
    assert.equal(response.status, 400, 'an unsupported response type must not issue a token');
    assert.equal(response.headers.get('expires_in'), null);
    assert.equal((await response.json()).ErrorId, 'PortalSTS0007');
  }

  for (const response of [
    await issue(),
    await issue('?response_type=token'),
    await issue('', { response_type: 'token' }),
  ]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('expires_in'), '900');
    await response.arrayBuffer();
  }
});

// @test-kind observation: hosted session F4 (paqvilo-developer hosted-f4 implicit runs a and b): the token service's GET, authorize route, error cache headers and anonymous AJAX answer.
test('the implicit grant routes answer GET, authorize and anonymous AJAX calls as the hosted service does', async (t) => {
  const { app, session } = await servicesFixture(t, [['ImplicitGrantFlow/RegisteredClientId', 'local-api']]);
  const get = await fetch(`${app.url}/_services/auth/token`, { headers: session });
  assert.equal(get.status, 404);
  assert.equal(get.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  assert.equal(await get.text(), '');
  const authorize = await fetch(`${app.url}/_services/auth/authorize`, { headers: session });
  assert.equal(authorize.status, 404);
  assert.match(authorize.headers.get('content-type'), /^text\/html/);
  await authorize.text();
  const refused = await fetch(`${app.url}/_services/auth/token?client_id=unknown`, {
    method: 'POST',
    headers: session,
  });
  assert.equal(refused.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  assert.equal(refused.headers.get('pragma'), 'no-cache');
  assert.equal(refused.headers.get('expires'), '-1');
  assert.match((await refused.json()).Timestamp, /^\d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d{2}:\d{2} [AP]M$/);
  const anonymous = await fetch(`${app.url}/_services/auth/token?state=${'s'.repeat(21)}`, {
    method: 'POST',
    headers: { 'x-requested-with': 'XMLHttpRequest' },
  });
  assert.equal(anonymous.status, 200, 'an anonymous call is answered before its parameters are checked');
  assert.equal(anonymous.headers.get('content-type'), null);
  assert.equal(anonymous.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  // .NET's JavaScriptSerializer writes "/" as "\/".
  const responded = anonymous.headers.get('x-responded-json');
  assert.ok(responded.startsWith('{"status":401,"headers":{"location":"http:\\/\\/'), responded);
  assert.equal(responded.includes('\\/SignIn?ReturnUrl='), true);
  assert.equal(JSON.parse(responded).headers.location.startsWith(app.url + '/SignIn?ReturnUrl='), true);
  assert.equal(await anonymous.text(), '');
});

test('the implicit grant flow can be turned off by site setting', async (t) => {
  const { app, session } = await servicesFixture(t, [['Connector/ImplicitGrantFlowEnabled', 'False']]);
  const response = await fetch(`${app.url}/_services/auth/token`, { method: 'POST', headers: session });
  assert.equal(response.status, 405, 'the token route falls through to page routing, which refuses the POST');
  assert.equal((await fetch(`${app.url}/_services/auth/publickey`)).status, 404);
});

// @test-kind security+observation: a state that is not a valid header value is never issued or echoed and the form body read is bounded; the refusal is the certificate error hosted session F4 answered such a state with (paqvilo-developer hosted-f4 implicit runs a and b).
test('the implicit grant token refuses a state that is not a header value and bounds the form body', async (t) => {
  const { app, session } = await servicesFixture(t, [['ImplicitGrantFlow/RegisteredClientId', 'local-api']]);
  const post = (query) => fetch(`${app.url}/_services/auth/token?${query}`, { method: 'POST', headers: session });
  const refused = await post('client_id=local-api&state=a%0D%0Ab');
  assert.equal(refused.status, 400);
  assert.match(refused.headers.get('content-type'), /^application\/json/);
  assert.equal(refused.headers.get('state'), null);
  assert.equal(refused.headers.get('expires_in'), null);
  assert.equal((await refused.json()).ErrorId, 'PortalSTS0018');
  const echoed = await post('client_id=local-api&state=abc');
  assert.equal(echoed.status, 200);
  assert.equal(echoed.headers.get('state'), 'abc');
  await echoed.text();
  const oversized = await fetch(`${app.url}/_services/auth/token`, {
    method: 'POST',
    headers: { ...session, 'content-type': 'application/x-www-form-urlencoded' },
    body: `client_id=local-api&pad=${'x'.repeat(70 * 1024)}`,
  });
  assert.equal(oversized.status, 413);
  await oversized.text();
});

test("ad and poll placement services render the portal's ad and poll markup", async (t) => {
  const { app, session } = await servicesFixture(t);
  const ad = await fetch(`${app.url}/_services/ads/${SITE}/placements/${AD_PLACEMENT}/random`, { headers: session });
  assert.equal(ad.status, 200);
  assert.equal(ad.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(
    await ad.text(),
    /<a class="ad-link" href="\/news\/" title="">[\s\S]*<div class="ad-copy"><p>Local ad copy<\/p><\/div>/,
  );
  assert.match(
    await (await fetch(`${app.url}/_services/ads/${SITE}/${AD}`, { headers: session })).text(),
    /Local ad copy/,
  );
  const poll = await (
    await fetch(`${app.url}/_services/polls/${SITE}/placements/${POLL_PLACEMENT}/random`, { headers: session })
  ).text();
  assert.match(poll, new RegExp(`<div class="poll-questionpanel" data-id="${POLL}" data-name="Sample">`));
  assert.match(poll, /Which option\?/);
  assert.equal(
    (
      await fetch(`${app.url}/_services/ads/00000000-0000-4000-8000-000000000000/placements/${AD_PLACEMENT}/random`, {
        headers: session,
      })
    ).status,
    404,
  );
});

function fakeResponse() {
  const response = { status: null, headers: {}, body: '' };
  return {
    response,
    writeHead(status, headers) {
      response.status = status;
      response.headers = headers;
    },
    end(body) {
      response.body = body ?? '';
    },
    json: () => JSON.parse(response.body),
  };
}

test('entity list OData feeds publish the list view with the legacy property model and query options', async () => {
  const ORG = ['0a000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-000000000002'];
  const store = await new DataStore({
    state: {
      mappings: {
        orgcontact: { entitySet: 'orgcontacts', idColumn: 'orgcontactid', nameColumn: 'name' },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        organisation: { entitySet: 'organisations', idColumn: 'organisationid', nameColumn: 'name' },
      },
      tables: {
        orgcontact: [
          {
            orgcontactid: '0c000000-0000-4000-8000-000000000001',
            name: 'Link A',
            role: 1,
            organisationid: { id: ORG[0], logical_name: 'organisation', name: 'Alpha' },
            contactid: { id: CONTACT, logical_name: 'contact', name: 'Ada' },
          },
          {
            orgcontactid: '0c000000-0000-4000-8000-000000000002',
            name: 'Link B',
            role: 2,
            organisationid: { id: ORG[1], logical_name: 'organisation', name: 'Beta' },
            contactid: { id: CONTACT, logical_name: 'contact', name: 'Ada' },
          },
          {
            orgcontactid: '0c000000-0000-4000-8000-000000000003',
            name: 'Link C',
            role: 1,
            organisationid: { id: ORG[1], logical_name: 'organisation', name: 'Beta' },
            contactid: null,
          },
        ],
      },
      permissions: [],
      settings: { permissionMode: 'permissive' },
    },
  }).init();
  const list = {
    id: '1d000000-0000-4000-8000-000000000001',
    name: 'Organisation Contacts',
    entityName: 'orgcontact',
    metadata: {
      adx_odata_enabled: true,
      adx_odata_entitysetname: 'OrgContactSet',
      adx_odata_entitytypename: 'orgcontact',
      adx_odata_view: '{2E000000-0000-4000-8000-000000000001}',
    },
  };
  // A site whose platform still serves list OData feeds (observed); by default they are removed.
  const portal = {
    lists: [
      list,
      {
        id: 'x',
        name: 'Hidden',
        entityName: 'orgcontact',
        metadata: { adx_odata_enabled: false, adx_odata_entitysetname: 'HiddenSet' },
      },
    ],
    website: { id: SITE },
    observed: { listODataFeeds: 'served' },
  };
  const metadata = {
    views: [
      {
        id: '2e000000-0000-4000-8000-000000000001',
        entity: 'orgcontact',
        fetchXml:
          '<fetch><entity name="orgcontact"><attribute name="orgcontactid"/><attribute name="name"/><attribute name="role"/><attribute name="organisationid"/><attribute name="contactid"/></entity></fetch>',
        fields: [{ name: 'name' }, { name: 'role' }, { name: 'organisationid' }, { name: 'contactid' }],
      },
    ],
    entities: {
      orgcontact: {
        fields: {
          name: { dataverseType: 'nvarchar' },
          role: {
            dataverseType: 'picklist',
            options: [
              { value: 1, label: 'Primary' },
              { value: 2, label: 'Deputy' },
            ],
          },
          organisationid: { dataverseType: 'lookup' },
          contactid: { dataverseType: 'lookup' },
        },
      },
    },
  };
  assert.deepEqual([...odataFeeds(portal).keys()], ['orgcontactset']);
  const context = { portal, metadata, store, readProvider: store, identity: {}, origin: 'http://localhost:3000' };
  const call = async (pathAndQuery, headers = { accept: 'application/json' }) => {
    const res = fakeResponse();
    const handled = await handleODataFeed(
      { method: 'GET', headers },
      res,
      new URL(pathAndQuery, 'http://localhost:3000'),
      context,
    );
    return { handled, ...res.response, json: () => JSON.parse(res.response.body) };
  };
  const service = await call('/_odata');
  assert.deepEqual(service.json(), {
    'odata.metadata': 'http://localhost:3000/_odata/$metadata',
    value: [{ name: 'OrgContactSet', url: 'OrgContactSet' }],
  });
  const edmx = await call('/_odata/$metadata');
  assert.match(edmx.headers['content-type'], /application\/xml/);
  assert.match(
    edmx.body,
    /<EntityType Name="orgcontact"><Key><PropertyRef Name="orgcontactid"\/><\/Key><Property Name="orgcontactid" Type="Edm.Guid" Nullable="false"\/><Property Name="name" Type="Edm.String"\/><Property Name="role" Type="Xrm.OptionSet"\/><Property Name="organisationid" Type="Xrm.EntityReference"\/>/,
  );
  // The authored query shape: filter on a lookup's Id with a parenthesised guid literal.
  const filtered = await call(
    `/_odata/OrgContactSet/?$filter=organisationid/Id eq (guid'${ORG[1]}')&$orderby=name desc`,
  );
  assert.equal(filtered.status, 200);
  assert.match(filtered.headers['content-type'], /^application\/json; odata=minimalmetadata/);
  const body = filtered.json();
  assert.equal(body['odata.metadata'], 'http://localhost:3000/_odata/$metadata#OrgContactSet');
  assert.deepEqual(
    body.value.map((entry) => entry.name),
    ['Link C', 'Link B'],
  );
  assert.deepEqual(body.value[1], {
    orgcontactid: '0c000000-0000-4000-8000-000000000002',
    name: 'Link B',
    role: { Name: 'Deputy', Value: 2 },
    organisationid: { Id: ORG[1], Name: 'Beta' },
    contactid: { Id: CONTACT, Name: 'Ada' },
    'list-id': list.id,
    'view-id': '2e000000-0000-4000-8000-000000000001',
    'entity-permissions-enabled': 'False',
  });
  const paged = (
    await call('/_odata/OrgContactSet?$orderby=name&$skip=1&$top=1&$select=name,role&$inlinecount=allpages')
  ).json();
  assert.deepEqual(paged, {
    'odata.metadata': 'http://localhost:3000/_odata/$metadata#OrgContactSet',
    'odata.count': '3',
    value: [{ name: 'Link B', role: { Name: 'Deputy', Value: 2 } }],
  });
  const logical = (
    await call("/_odata/OrgContactSet?$filter=role/Value eq 1 and (contactid eq null or startswith(name,'Link A'))")
  ).json();
  assert.deepEqual(logical.value.map((entry) => entry.name).sort(), ['Link A', 'Link C']);
  const single = (await call("/_odata/OrgContactSet(guid'0c000000-0000-4000-8000-000000000001')")).json();
  assert.equal(single['odata.metadata'], 'http://localhost:3000/_odata/$metadata#OrgContactSet/@Element');
  assert.equal(single.name, 'Link A');
  assert.equal((await call('/_odata/HiddenSet')).status, 404);
  assert.equal((await call("/_odata/OrgContactSet?$filter=name eq 'x' or")).status, 400);
  for (const filter of [
    'role/Value eq ' + '0'.repeat(100000) + 'x',
    'role/Value eq -' + '0'.repeat(100000) + '.',
    ' '.repeat(100000) + '!',
  ])
    assert.equal((await call('/_odata/OrgContactSet?$filter=' + encodeURIComponent(filter))).status, 400);
  // Parentheses or `not` nested beyond 100 levels are refused as a bad $filter, not a stack exhaustion.
  const nestedParentheses = '('.repeat(1000) + "name eq 'x'" + ')'.repeat(1000);
  assert.equal((await call('/_odata/OrgContactSet?$filter=' + encodeURIComponent(nestedParentheses))).status, 400);
  const deepParentheses = '('.repeat(10000) + "name eq 'x'" + ')'.repeat(10000);
  assert.equal((await call('/_odata/OrgContactSet?$filter=' + encodeURIComponent(deepParentheses))).status, 400);
  const nestedNot = 'not '.repeat(1000) + "name eq 'x'";
  assert.equal((await call('/_odata/OrgContactSet?$filter=' + encodeURIComponent(nestedNot))).status, 400);
  assert.equal((await call('/_odata/OrgContactSet', { accept: 'application/atom+xml' })).status, 406);
  assert.equal((await call('/other')).handled, false);
});

test('OData feeds keep the exact digits of decimal values and $filter literals beyond double precision', async () => {
  const exact = (value) => ({ $type: 'DataverseNumeric', numericType: 'Decimal', value });
  const store = await new DataStore({
    state: {
      mappings: { priceitem: { entitySet: 'priceitems', idColumn: 'priceitemid', nameColumn: 'name' } },
      tables: {
        priceitem: [
          {
            priceitemid: '0d000000-0000-4000-8000-000000000001',
            name: 'Exact A',
            amount: exact('12345678901234567890.1'),
          },
          {
            priceitemid: '0d000000-0000-4000-8000-000000000002',
            name: 'Exact B',
            amount: exact('12345678901234567890.2'),
          },
          { priceitemid: '0d000000-0000-4000-8000-000000000003', name: 'Ordinary', amount: 12.5 },
        ],
      },
      permissions: [],
      settings: { permissionMode: 'permissive' },
    },
  }).init();
  const portal = {
    lists: [
      {
        id: '1d000000-0000-4000-8000-000000000002',
        name: 'Price Items',
        entityName: 'priceitem',
        metadata: {
          adx_odata_enabled: true,
          adx_odata_entitysetname: 'PriceItemSet',
          adx_odata_entitytypename: 'priceitem',
          adx_odata_view: '{2E000000-0000-4000-8000-000000000002}',
        },
      },
    ],
    website: { id: SITE },
    observed: { listODataFeeds: 'served' },
  };
  const metadata = {
    views: [
      {
        id: '2e000000-0000-4000-8000-000000000002',
        entity: 'priceitem',
        fetchXml:
          '<fetch><entity name="priceitem"><attribute name="priceitemid"/><attribute name="name"/><attribute name="amount"/></entity></fetch>',
        fields: [{ name: 'name' }, { name: 'amount' }],
      },
    ],
    entities: { priceitem: { fields: { name: { dataverseType: 'nvarchar' }, amount: { dataverseType: 'money' } } } },
  };
  const context = { portal, metadata, store, readProvider: store, identity: {}, origin: 'http://localhost:3000' };
  const call = async (pathAndQuery) => {
    const res = fakeResponse();
    await handleODataFeed(
      { method: 'GET', headers: { accept: 'application/json' } },
      res,
      new URL(pathAndQuery, 'http://localhost:3000'),
      context,
    );
    return res.response;
  };
  const names = async (filter) => {
    const response = await call(`/_odata/PriceItemSet?$filter=${encodeURIComponent(filter)}&$orderby=name`);
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).value.map((entry) => entry.name);
  };
  const all = await call('/_odata/PriceItemSet?$orderby=name');
  // Ordinary decimals keep the JSON number form.
  assert.match(all.body, /"name":"Ordinary","amount":12\.5[,}]/);
  assert.match(all.body, /"name":"Exact A","amount":12345678901234567890\.1[,}]/);
  assert.match(all.body, /"name":"Exact B","amount":12345678901234567890\.2[,}]/);
  assert.deepEqual(await names('amount eq 12345678901234567890.1'), ['Exact A']);
  assert.deepEqual(await names('amount eq 12345678901234567890.2'), ['Exact B']);
  assert.deepEqual(await names('amount gt 12345678901234567890.15'), ['Exact B']);
  assert.deepEqual(await names('amount eq 12.5'), ['Ordinary']);
  const ordered = JSON.parse((await call('/_odata/PriceItemSet?$orderby=amount desc')).body).value.map(
    (entry) => entry.name,
  );
  assert.deepEqual(ordered, ['Exact B', 'Exact A', 'Ordinary']);
});

// @test-kind security: a long flat $filter chain must not exhaust the stack, and nesting past the limit must stay a 400 feed error.
test('OData $filter evaluates 20,000-term flat chains, allows nesting at the limit and refuses deeper nesting as odata.error', async () => {
  const store = await new DataStore({
    state: {
      mappings: { orgcontact: { entitySet: 'orgcontacts', idColumn: 'orgcontactid', nameColumn: 'name' } },
      tables: {
        orgcontact: [
          { orgcontactid: '0c000000-0000-4000-8000-000000000001', name: 'Link A', role: 1 },
          { orgcontactid: '0c000000-0000-4000-8000-000000000002', name: 'Link B', role: 2 },
        ],
      },
      permissions: [],
      settings: { permissionMode: 'permissive' },
    },
  }).init();
  const portal = {
    lists: [
      {
        id: '1d000000-0000-4000-8000-000000000001',
        name: 'Organisation Contacts',
        entityName: 'orgcontact',
        metadata: {
          adx_odata_enabled: true,
          adx_odata_entitysetname: 'OrgContactSet',
          adx_odata_entitytypename: 'orgcontact',
          adx_odata_view: '{2E000000-0000-4000-8000-000000000001}',
        },
      },
    ],
    website: { id: '5e000000-0000-4000-8000-000000000001' },
    observed: { listODataFeeds: 'served' },
  };
  const metadata = {
    views: [
      {
        id: '2e000000-0000-4000-8000-000000000001',
        entity: 'orgcontact',
        name: 'Organisation Contacts',
        fetchXml:
          '<fetch><entity name="orgcontact"><attribute name="orgcontactid"/><attribute name="name"/><attribute name="role"/></entity></fetch>',
        fields: [{ name: 'name' }, { name: 'role' }],
      },
    ],
    entities: {
      orgcontact: {
        fields: {
          name: { dataverseType: 'nvarchar' },
          role: {
            dataverseType: 'picklist',
            options: [
              { value: 1, label: 'Primary' },
              { value: 2, label: 'Deputy' },
            ],
          },
        },
      },
    },
  };
  const context = { portal, metadata, store, readProvider: store, identity: {}, origin: 'http://localhost:3000' };
  const call = async (filter) => {
    const res = fakeResponse();
    await handleODataFeed(
      { method: 'GET', headers: { accept: 'application/json' } },
      res,
      new URL(`/_odata/OrgContactSet?$filter=${encodeURIComponent(filter)}`, 'http://localhost:3000'),
      context,
    );
    return { status: res.response.status, json: () => JSON.parse(res.response.body) };
  };
  const names = async (filter) => (await call(filter)).json().value.map((entry) => entry.name);
  const absent = Array.from({ length: 19999 }, (_, i) => `name eq 'absent ${i}'`);
  assert.deepEqual(await names([...absent, "name eq 'Link B'"].join(' or ')), ['Link B']);
  assert.deepEqual(await names(Array.from({ length: 20000 }, () => "name ne 'absent'").join(' and ')), [
    'Link A',
    'Link B',
  ]);
  const atLimit = `${'('.repeat(100)}name eq 'Link A'${')'.repeat(100)}`;
  assert.deepEqual(await names(atLimit), ['Link A']);
  const beyondLimit = await call(`${'('.repeat(101)}name eq 'Link A'${')'.repeat(101)}`);
  assert.equal(beyondLimit.status, 400);
  assert.equal(beyondLimit.json()['odata.error'].message.value, 'The $filter expression is nested too deeply.');
});

test('native grid actions activate, deactivate, associate, disassociate and download the view as CSV', async (t) => {
  const { simulatorFixture, parentId, otherParentId, acceptedId, pendingId } = await import('./fixtures/subgrid.mjs');
  const app = await simulatorFixture(t);
  const session = signInHeaders(app, 'editor', { roles: ['Editor'] });
  const page = await (await fetch(`${app.url}/?id=${parentId}`, { headers: session })).text();
  const start = page.indexOf('class="entity-grid subgrid');
  const layouts = JSON.parse(
    Buffer.from(/data-view-layouts="([^"]*)"/.exec(page.slice(start))[1], 'base64').toString('utf8'),
  );
  const secure = layouts[0].Base64SecureConfiguration;
  const call = (action, body) =>
    fetch(`${app.url}/_services/${action}/site`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-requested-with': 'XMLHttpRequest',
        __RequestVerificationToken: app.csrf,
        ...session,
      },
      body: JSON.stringify(body),
    });
  const child = (id) => app.store.snapshot().tables.child.find((row) => row.childkey === id);
  const stateOf = (row) => Number(typeof row.statecode === 'object' ? row.statecode?.value : row.statecode);

  assert.equal((await call('action-deactivate', { LogicalName: 'child', Id: pendingId })).status, 204);
  assert.equal(stateOf(child(pendingId)), 1);
  assert.equal((await call('action-activate', { LogicalName: 'child', Id: pendingId })).status, 204);
  assert.equal(stateOf(child(pendingId)), 0);
  assert.equal((await call('action-activate', { LogicalName: 'child', Id: 'not-a-guid' })).status, 400);

  const relationship = { SchemaName: 'children' };
  const moved = {
    Target: { LogicalName: 'parent', Id: otherParentId },
    Relationship: relationship,
    RelatedEntities: [{ LogicalName: 'child', Id: acceptedId }],
  };
  // One-to-many: associating sets the related row's lookup, disassociating clears it.
  assert.equal((await call('entity-lookup-associate', moved)).status, 204);
  assert.deepEqual(child(acceptedId).parentlookup, { id: otherParentId, logical_name: 'parent', name: 'Other parent' });
  assert.equal((await call('entity-grid-disassociate', moved)).status, 204);
  assert.equal(child(acceptedId).parentlookup, null);
  assert.equal(
    (await call('entity-lookup-associate', { ...moved, Relationship: { SchemaName: 'unknown' } })).status,
    403,
  );

  const columns = [{ LogicalName: 'name', Name: 'Child name', Type: 0 }];
  {
    const action = 'download-as-csv';
    const format = null;
    const response = await call(action, { base64SecureConfiguration: secure, columns, viewName: 'Children' });
    assert.equal(response.status, 200, action);
    assert.equal(response.headers.get('x-sim-download-format'), format);
    const { success, sessionKey } = await response.json();
    assert.equal(success, true);
    const file = await fetch(`${app.url}/_services/${action}/site?key=${encodeURIComponent(sessionKey)}`, {
      headers: session,
    });
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'text/csv');
    assert.equal(file.headers.get('content-disposition'), 'attachment; filename="Children.csv"');
    const bytes = Buffer.from(await file.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'the CSV starts with a UTF-8 byte order mark');
    const lines = bytes.subarray(3).toString('utf8').split('\r\n');
    assert.equal(lines[0], '"Child name",');
    assert.ok(lines.includes('"Pending child",'), lines.join('|'));
    // A download key is served once.
    assert.equal(
      (await fetch(`${app.url}/_services/${action}/site?key=${encodeURIComponent(sessionKey)}`, { headers: session }))
        .status,
      204,
    );
  }
});

async function associationFixture(t) {
  const { simulatorFixture, parentId, otherParentId, acceptedId, pendingId, foreignId } =
    await import('./fixtures/subgrid.mjs');
  const tags = [1, 2].map((n) => `66666666-6666-6666-6666-66666666666${n}`);
  const app = await simulatorFixture(t, {
    edit: (state) => {
      state.mappings.tag = { entitySet: 'tags', idColumn: 'tagkey', nameColumn: 'name' };
      state.mappings.parent_tag = { entitySet: 'parent_tags', idColumn: 'parent_tagid', intersect: true };
      state.mappings.parent.relationships.parent_tags = {
        entity: 'tag',
        from: 'parentkey',
        to: 'tagkey',
        many: true,
        type: 'many-to-many',
        schemaName: 'parent_tags',
        intersect: { entity: 'parent_tag', from: 'parentkey', to: 'tagkey' },
      };
      state.tables.tag = tags.map((tagkey, index) => ({ tagkey, name: `Tag ${index}` }));
      state.tables.parent_tag = [];
      // The visitor may write only the children that name them as their contact.
      const [parents, children] = state.permissions;
      parents.operations.push('append', 'appendTo');
      Object.assign(children, {
        scope: 'contact',
        field: 'contact',
        operations: ['read', 'update', 'append', 'appendTo'],
      });
      state.permissions.push({ ...parents, id: 'editor-tag', entity: 'tag' });
      for (const row of state.tables.child) row.contact = row.childkey === foreignId ? 'someone else' : 'editor';
    },
  });
  const session = signInHeaders(app, 'editor', { roles: ['Editor'] });
  const call = (action, schemaName, ids, target = { LogicalName: 'parent', Id: otherParentId }) =>
    fetch(`${app.url}/_services/${action}/site`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf, ...session },
      body: JSON.stringify({
        Target: target,
        Relationship: { SchemaName: schemaName },
        RelatedEntities: ids.map((Id) => ({ LogicalName: 'related', Id })),
      }),
    });
  return { app, call, parentId, otherParentId, acceptedId, pendingId, foreignId, tags };
}
const MISSING = '99999999-9999-4999-8999-999999999999';

test('a refused record leaves a one-to-many association or disassociation of several records unwritten', async (t) => {
  const { app, call, parentId, acceptedId, pendingId, foreignId } = await associationFixture(t);
  const parents = () =>
    app.store
      .snapshot()
      .tables.child.map((row) => [row.childkey, row.parentlookup?.id ?? row.parentlookup])
      .filter(([id]) => id !== foreignId);
  const before = parents();
  for (const [refused, status] of [
    [MISSING, 404],
    [foreignId, 403],
    ['nope', 400],
  ]) {
    for (const action of ['entity-lookup-associate', 'entity-grid-disassociate']) {
      const response = await call(action, 'children', [acceptedId, refused, pendingId]);
      assert.equal(response.status, status, `${action} ${refused}`);
      assert.deepEqual(parents(), before, `${action} ${refused}`);
    }
  }
  assert.equal((await call('entity-lookup-associate', 'children', [acceptedId], null)).status, 400);
  assert.equal((await call('entity-lookup-associate', 'children', [acceptedId, pendingId, acceptedId])).status, 204);
  assert.ok(parents().every(([, id]) => id !== parentId));
  assert.equal((await call('entity-grid-disassociate', 'children', [acceptedId, pendingId])).status, 204);
  assert.ok(parents().every(([, id]) => id == null));
});

test('a refused record leaves a many-to-many association or disassociation of several records unwritten', async (t) => {
  const { app, call, tags } = await associationFixture(t);
  const edges = () => app.store.snapshot().tables.parent_tag.map((row) => row.tagkey?.id ?? row.tagkey);
  const missing = await call('entity-lookup-associate', 'parent_tags', [tags[0], MISSING, tags[1]]);
  assert.equal(missing.status, 404);
  assert.deepEqual(edges(), []);
  assert.equal((await call('entity-lookup-associate', 'parent_tags', [tags[0], 'nope'])).status, 400);
  assert.deepEqual(edges(), []);
  assert.equal((await call('entity-lookup-associate', 'parent_tags', tags)).status, 204);
  assert.deepEqual(edges(), tags);
  assert.equal((await call('entity-grid-disassociate', 'parent_tags', [tags[0], MISSING])).status, 404);
  assert.deepEqual(edges(), tags);
  assert.equal((await call('entity-grid-disassociate', 'parent_tags', tags)).status, 204);
  assert.deepEqual(edges(), []);
});

test('a live portal gets one association request per record and stops at the first refusal', async (t) => {
  const { handleNativeService } = await import('../lib/native-services.mjs');
  const { serveRoutes } = await import('./support/route-server.mjs');
  const id = (digit) => `${String(digit).repeat(8)}-0000-4000-8000-000000000000`;
  const relationships = {
    parent_tags: { entity: 'tag', from: 'parentid', to: 'tagid', many: true, schemaName: 'parent_tags', intersect: {} },
  };
  const parent = { logicalName: 'parent', entitySet: 'parents', idColumn: 'parentid', relationships };
  const requests = [];
  const context = {
    config: { mode: 'live' },
    portal: { website: { id: id(9) } },
    csrf: 'invented-token',
    origin: 'http://localhost:3000',
    identity: {},
    store: new DataStore({ state: { mappings: { parent }, tables: {}, permissions: [], settings: {} } }),
    change: (fn) => fn(),
    liveMapping: (logical) => ({ entitySet: `${logical}s` }),
    live: {
      request: async (url, { method }) => {
        requests.push(`${method} ${url}`);
        return { status: requests.length === 2 ? 404 : 204 };
      },
    },
  };
  const origin = await serveRoutes(t, (req, res, url) => handleNativeService(req, res, url, context));
  const response = await fetch(`${origin}/_services/entity-lookup-associate/${id(9)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: context.csrf },
    body: JSON.stringify({
      Target: { LogicalName: 'parent', Id: id(1) },
      Relationship: { SchemaName: 'parent_tags' },
      RelatedEntities: [2, 3, 4].map((digit) => ({ LogicalName: 'tag', Id: id(digit) })),
    }),
  });
  assert.equal(response.status, 404);
  assert.deepEqual(requests, Array(2).fill(`POST /_api/parents(${id(1)})/parent_tags/$ref`));
});

test('a grid answers when the time zone cookie is not valid percent-encoding', async (t) => {
  const { simulatorFixture, parentId } = await import('./fixtures/subgrid.mjs');
  const app = await simulatorFixture(t);
  const session = signInHeaders(app, 'editor', { roles: ['Editor'] });
  const page = await (await fetch(`${app.url}/?id=${parentId}`, { headers: session })).text();
  const start = page.indexOf('class="entity-grid subgrid');
  const [layout] = JSON.parse(
    Buffer.from(/data-view-layouts="([^"]*)"/.exec(page.slice(start))[1], 'base64').toString('utf8'),
  );
  const response = await fetch(`${app.url}/_services/entity-subgrid-data.json/site`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      __RequestVerificationToken: app.csrf,
      ...session,
      cookie: [session.cookie, 'timeZoneCode=100%'].filter(Boolean).join('; '),
    },
    body: JSON.stringify({ base64SecureConfiguration: layout.Base64SecureConfiguration, page: 1, pageSize: 2 }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).Records.length, 2);
});

test("list OData feeds are removed by default: /_odata falls through to the site's page-not-found handling", async () => {
  // Power Pages removed list OData feeds by June 2026 (the feed URL answers the 404 page).
  const list = {
    id: '1d000000-0000-4000-8000-000000000002',
    name: 'Feed',
    entityName: 'orgcontact',
    metadata: { adx_odata_enabled: true, adx_odata_entitysetname: 'FeedSet' },
  };
  const res = fakeResponse();
  assert.equal(
    await handleODataFeed({ method: 'GET', headers: {} }, res, new URL('http://localhost:3000/_odata/FeedSet'), {
      portal: { lists: [list], website: { id: SITE } },
    }),
    false,
  );
  assert.equal(
    await handleODataFeed({ method: 'GET', headers: {} }, res, new URL('http://localhost:3000/_odata'), {
      portal: { lists: [list], website: { id: SITE } },
    }),
    false,
  );
});
