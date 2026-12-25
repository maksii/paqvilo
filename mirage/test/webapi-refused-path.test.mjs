// @test-kind observation: hosted Power Pages recording (two runs, 68 of 68 answers equal, signed in, a valid token on every write, a table with all rights): every method on a /_api path with an HTML entity after the table name answers the same 500 page and changes nothing; a HEAD of a row that asks for JSON answers 406 (two runs); restated on an invented table.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = '88888888-8888-4888-8888-888888888801';
const LINE = '88888888-8888-4888-8888-888888888802';
const CONTACT = '88888888-8888-4888-8888-888888888803';
const SET = '/_api/x_lines';
const ROW = `${SET}(${LINE})`;
// Each entity as written and percent-encoded.
const ENTITIES = ['&lt;', '&gt;', '&amp;', '%26lt%3B', '%26gt%3B', '%26amp%3B', '%26lt;'];
const HOSTED = {
  webApiReadResponse: 'jsonnet-indented',
  webApiWriteResponse: 'portal-empty-204',
  evidence: 'Invented loopback fixture for a hosted site.',
};

async function portal(t, observed = HOSTED) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'webapi-refused-path-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${SITE}\nadx_name: Contoso lines`);
  await fs.writeFile(
    path.join(dir, 'sitesetting.yml'),
    "- adx_name: Webapi/x_line/enabled\n  adx_value: 'true'\n- adx_name: Webapi/x_line/fields\n  adx_value: 'x_name'",
  );
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: dir,
      stateFile: path.join(dir, 'state.json'),
      watch: false,
      observed,
      initial: {
        mappings: {
          x_line: { entitySet: 'x_lines', idColumn: 'x_lineid', nameColumn: 'x_name', fields: { x_name: {} } },
          contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        },
        tables: {
          x_line: [{ x_lineid: LINE, x_name: 'Invented line' }],
          contact: [{ contactid: CONTACT, fullname: 'Invented Visitor' }],
        },
        permissions: [
          {
            id: 'lines',
            entity: 'x_line',
            scope: 'global',
            roles: ['Member'],
            operations: ['read', 'update', 'create', 'delete', 'append', 'appendTo'],
          },
        ],
        settings: { permissionMode: 'enforce' },
        simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
      },
    }),
  );
  const { cookie } = signInHeaders(app, CONTACT, { roles: ['Member'] });
  const token = /value="([^"]+)"/.exec(
    await (await fetch(`${app.url}/_layout/tokenhtml`, { headers: { cookie } })).text(),
  )[1];
  const call = async (method, route, { body, headers = {}, withToken = true } = {}) => {
    const write = !['GET', 'HEAD'].includes(method);
    const response = await fetch(app.url + route, {
      method,
      body: body && JSON.stringify(body),
      headers: {
        cookie,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(write && withToken ? { __RequestVerificationToken: token } : {}),
        ...headers,
      },
    });
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  const rows = () => JSON.stringify(app.store.tableRows('x_line'));
  return { call, rows };
}

/** The recorded requests for one entity, at the end of the path. */
const requests = (entity) => [
  ['GET', SET + entity],
  ['GET', ROW + entity],
  ['HEAD', SET + entity],
  ['HEAD', ROW + entity],
  ['POST', SET + entity, { x_name: 'posted' }],
  ['PATCH', ROW + entity, { x_name: 'patched' }],
  ['PUT', `${ROW}/x_name${entity}`, { value: 'put' }],
  ['DELETE', `${ROW}/x_name${entity}`],
  ['DELETE', ROW + entity],
];

function assertErrorPage(answer, method, label) {
  assert.equal(answer.status, 500, label);
  assert.equal(answer.headers.get('content-type'), 'text/html; charset=utf-8', label);
  const length = Number(answer.headers.get('content-length'));
  if (method === 'HEAD') {
    assert.equal(answer.text, '', label);
    assert.ok(length > 1000, label);
    return;
  }
  assert.equal(length, Buffer.byteLength(answer.text), label);
  assert.match(answer.text, /<title>We're sorry, but something went wrong \(500\)<\/title>/, label);
}

test('every method on a path with an HTML entity answers the error page and changes nothing', async (t) => {
  for (const observed of [HOSTED, null]) {
    const { call, rows } = await portal(t, observed);
    const before = rows();
    for (const entity of ENTITIES)
      for (const [method, route, body] of requests(entity)) {
        const label = `${method} ${route} ${observed ? 'hosted' : 'default'}`;
        assertErrorPage(await call(method, route, { body }), method, label);
        assert.equal(rows(), before, label);
      }
  }
});

test('the error page is the general one, and HEAD names its length', async (t) => {
  const { call } = await portal(t);
  const page = await call('GET', ROW + '&lt;');
  const lines = page.text.split('\r\n');
  assert.equal(
    lines[0],
    "<!DOCTYPE html PUBLIC '-//W3C//DTD XHTML 1.0 Transitional//EN' 'http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd'>",
  );
  assert.equal(page.text.replaceAll('\r\n', '').includes('\n'), false);
  assert.match(page.text, /<div class='dialog' role='main'>/);
  assert.match(page.text, /<h1>We're sorry, but something went wrong\. Please try again, and if this persists/);
  assert.match(page.text, /<h1>Error ID # \[[0-9a-f-]{36}\]<\/h1>/);
  assert.match(page.text, /<p><small>\d+\/\d+\/\d{4} \d+:\d\d:\d\d [AP]M&nbsp;UTC<\/small><\/p>/);
  const head = await call('HEAD', ROW + '&lt;');
  // The date and the hour can gain a digit between the two requests.
  const difference = Number(head.headers.get('content-length')) - Number(page.headers.get('content-length'));
  assert.ok(Math.abs(difference) <= 2, String(difference));
});

test('the same requests without an entity read and write', async (t) => {
  const { call, rows } = await portal(t);
  assert.equal((await call('GET', ROW + '?$select=x_name')).status, 200);
  assert.equal((await call('POST', SET, { body: { x_name: 'second' } })).status, 204);
  assert.equal((await call('PATCH', ROW, { body: { x_name: 'changed' } })).status, 204);
  assert.match(rows(), /changed.*second/);
  assert.equal((await call('DELETE', ROW)).status, 204);
  assert.doesNotMatch(rows(), /changed/);
});

test('a HEAD of a row that asks for JSON answers 406 without a body or a content type', async (t) => {
  for (const observed of [HOSTED, null]) {
    const { call } = await portal(t, observed);
    const head = await call('HEAD', ROW + '?$select=x_name', { headers: { accept: 'application/json' } });
    assert.equal(head.status, 406);
    assert.equal(head.headers.get('content-length'), '0');
    assert.equal(head.headers.get('content-type'), null);
    assert.equal(head.text, '');
  }
});

// @test-kind observation: hosted Power Pages recording (two runs, signed in, a table with all rights): <, > or & in the address of a write answers the 500 page also without the request token and also before the table name; restated on an invented table.
test('a write with such a character is refused before the token and before the table name', async (t) => {
  const { call, rows } = await portal(t);
  const before = rows();
  for (const [method, route, withToken] of [
    ['PATCH', ROW + '%3C', false],
    ['PATCH', ROW + '&lt;', false],
    ['POST', '/_api/&lt;x_lines', true],
    ['PATCH', `/_api/&lt;/x_lines(${LINE})`, true],
    ['POST', '/_api/%26lt%3B/x_lines', true],
  ])
    assertErrorPage(await call(method, route, { body: { x_name: 'x' }, withToken }), method, `${method} ${route}`);
  assert.equal(rows(), before);
});

// @test-kind observation: hosted Power Pages recording (two runs): a POST, PATCH or DELETE with a query parameter that the Web API does not read answers 400 9004010B and writes nothing, whatever the value; $select and $filter are read; restated on an invented table.
test('a write with a query parameter that the Web API does not read is refused and writes nothing', async (t) => {
  const { call, rows } = await portal(t);
  const before = rows();
  for (const [query, name] of [
    ['x=1', 'x'],
    ['x=&lt;b', 'x'],
    ['x=%3Cscript%3E', 'x'],
    ['x', '{0}'],
    ['x=1&x=1', 'x'],
    ['$select=x_name&x=1', 'x'],
    ['=1&x=1', 'x'],
    ['=&tag=x', 'tag'],
  ])
    for (const [method, route] of [
      ['POST', SET],
      ['PATCH', ROW],
      ['DELETE', ROW],
    ]) {
      const label = `${method} ?${query}`;
      const answer = await call(method, `${route}?${query}`, { body: { x_name: 'x' } });
      assert.equal(answer.status, 400, `${label} ${answer.text}`);
      const { code, message } = JSON.parse(answer.text).error;
      assert.deepEqual([code, message], ['9004010B', `The ${name} query parameter is not supported`], label);
      assert.equal(rows(), before, label);
    }
  for (const query of ['', '$select=x_name', "$filter=x_name eq 'none'"])
    assert.equal((await call('PATCH', `${ROW}?${query}`, { body: { x_name: 'kept' } })).status, 204, query);
  assert.match(rows(), /kept/);
  assert.equal((await call('POST', `${SET}?`, { body: { x_name: 'second' } })).status, 204);
});

// @test-kind unproven: not recorded: a HEAD with an entity before the table name
test('a HEAD with an entity before the table name is handled as before', async (t) => {
  const { call } = await portal(t);
  assert.equal((await call('HEAD', '/_api/&lt;x_lines')).status, 406);
});

// @test-kind contract: observed.requestValidation: diagnostic turns the path rule off for every method
test('requestValidation diagnostic leaves such a write to the Web API', async (t) => {
  const { call } = await portal(t, { requestValidation: 'diagnostic', evidence: 'Invented loopback fixture.' });
  const answer = await call('PATCH', ROW + '&lt;', { body: { x_name: 'x' } });
  assert.equal(answer.headers.get('content-type').startsWith('application/json'), true);
});
