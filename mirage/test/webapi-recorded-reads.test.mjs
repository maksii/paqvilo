// @test-kind observation: paqvilo-developer online-behaviour-parity list-p-liquid (two runs of 270 read-only requests, signed in and not signed in): GET, HEAD and OPTIONS of a set, a row and a selected column for a table that is not enabled, one that is no table and one the visitor may not read; restated on invented tables.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = '99999999-9999-4999-8999-999999999901';
const ROW = '99999999-9999-4999-8999-999999999902';
const CONTACT = '99999999-9999-4999-8999-999999999903';
// The recorded site has Webapi/error/innererror true and sends innererror with each of these errors.
const RECORDED = {
  webApiReadResponse: 'jsonnet-indented',
  webApiInnerError: 'all-errors',
  evidence: 'Invented loopback fixture for a hosted site.',
};
const refusal = (status, code, message, type) => ({
  status,
  body: { error: { code, message, innererror: { code, message, type } } },
});
const notEnabled = (table) =>
  refusal(404, '9004010C', `Resource not found for the segment ${table}.`, 'ResourceDoesNotExists');
const unknown = refusal(
  400,
  '9004010A',
  'An unexpected error occurred while processing the request',
  'UnexpectedError',
);
const denied = refusal(
  403,
  '90040120',
  "You don't have permission to read the x_open table.",
  'EntityPermissionReadIsMissing',
);
// Each entity set with what a GET of a signed-in and of an anonymous visitor answers.
const SETS = [
  ['x_rows', notEnabled('x_row')],
  ['x_offs', notEnabled('x_off')],
  ['x_nosuchthings', unknown],
  ['x_opens', { status: 200 }, denied],
];
const addresses = (set) => [`/_api/${set}`, `/_api/${set}(${ROW})`, `/_api/${set}(${ROW})?$select=x_name`];

async function portal(t, observed) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'webapi-recorded-reads-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${SITE}\nadx_name: Contoso reads`);
  const settings = [
    ['Webapi/x_off/enabled', 'false'],
    ['Webapi/x_off/fields', 'x_name'],
    ['Webapi/x_open/enabled', 'true'],
    ['Webapi/x_open/fields', 'x_name'],
    ['Webapi/error/innererror', 'true'],
  ];
  await fs.writeFile(
    path.join(dir, 'sitesetting.yml'),
    settings.map(([name, value]) => `- adx_name: ${name}\n  adx_value: '${value}'`).join('\n'),
  );
  const mapping = (set, table) => ({
    entitySet: set,
    idColumn: `${table}id`,
    nameColumn: 'x_name',
    fields: { x_name: {} },
  });
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: dir,
      stateFile: path.join(dir, 'state.json'),
      watch: false,
      observed,
      initial: {
        mappings: {
          x_row: mapping('x_rows', 'x_row'),
          x_off: mapping('x_offs', 'x_off'),
          x_open: mapping('x_opens', 'x_open'),
          contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        },
        tables: {
          x_row: [],
          x_off: [],
          x_open: [{ x_openid: ROW, x_name: 'Invented row' }],
          contact: [{ contactid: CONTACT, fullname: 'Invented Visitor' }],
        },
        permissions: [{ id: 'open', entity: 'x_open', scope: 'global', roles: ['Member'], operations: ['read'] }],
        settings: { permissionMode: 'enforce' },
        simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
      },
    }),
  );
  const { cookie } = signInHeaders(app, CONTACT, { roles: ['Member'] });
  return async (method, route, { signedIn, accept }) => {
    const response = await fetch(app.url + route, {
      method,
      headers: { ...(signedIn ? { cookie } : {}), ...(accept ? { accept } : {}) },
    });
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
}

/** Every visitor and Accept header the recording sent. */
const VISITS = [true, false].flatMap((signedIn) =>
  ['application/json', '*/*', null].map((accept) => ({ signedIn, accept })),
);

test('a GET of a set, a row and a selected column answers the recorded status and body', async (t) => {
  const call = await portal(t, RECORDED);
  for (const [set, signedIn, anonymous = signedIn] of SETS)
    for (const route of addresses(set))
      for (const visit of VISITS) {
        const expected = visit.signedIn ? signedIn : anonymous;
        const label = `${route} ${visit.signedIn ? 'signed in' : 'anonymous'} ${visit.accept}`;
        const answer = await call('GET', route, visit);
        assert.equal(answer.status, expected.status, label);
        assert.equal(answer.headers.get('content-type'), 'application/json; charset=utf-8', label);
        if (expected.body) assert.deepEqual(JSON.parse(answer.text), expected.body, label);
      }
});

test('HEAD and OPTIONS of every table address answer 406, with and without the site observations', async (t) => {
  for (const observed of [RECORDED, null]) {
    const call = await portal(t, observed);
    for (const [set] of SETS)
      for (const route of addresses(set))
        for (const visit of VISITS)
          for (const method of ['HEAD', 'OPTIONS']) {
            const label = `${method} ${route} ${visit.signedIn ? 'signed in' : 'anonymous'} ${visit.accept}`;
            const answer = await call(method, route, visit);
            assert.equal(answer.status, 406, label);
            assert.equal(answer.text, '', label);
            assert.equal(answer.headers.get('content-length'), '0', label);
            assert.equal(answer.headers.get('cache-control'), 'no-cache, no-store, must-revalidate', label);
            assert.equal(answer.headers.get('server-timing'), 'response-code; desc=406', label);
            for (const name of ['content-type', 'allow', 'access-control-allow-origin'])
              assert.equal(answer.headers.get(name), null, `${label} ${name}`);
          }
  }
});
