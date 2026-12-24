// @test-kind contract: the bound on joined rows is Mirage's own, so its error has to name the link and the setting
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { accessToken, inventedSecret } from './support/signed-in-dataverse.mjs';

const id = (kind, n) => `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const APP = id(90, 1);
const SECRET = `PAQ_JOIN_LIMIT_SECRET_${process.pid}`;
const ROWS = 20;
const JOINED = ROWS * ROWS;
const LIMIT = 100;
const joined = (alias = 'note') =>
  '<fetch distinct="true"><entity name="x_order"><attribute name="x_orderid"/>' +
  `<link-entity name="x_note" from="x_customerid" to="x_customerid" alias="${alias}"/></entity></fetch>`;
const table = (name) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  fields: { x_customerid: { dataverseType: 'uniqueidentifier' } },
});
const rowsOf = (name, kind, extra = () => ({})) =>
  Array.from({ length: ROWS }, (_, n) => ({ [`${name}id`]: id(kind, n), x_customerid: id(1, 1), ...extra(n) }));
const globalRead = (entity) => ({ id: entity, entity, scope: 'global', roles: ['Reader'], operations: ['read'] });
const NAMED = new RegExp(
  `more than ${LIMIT} intermediate rows\\. This is a local safety limit, not a Dataverse limit; ` +
    String.raw`the link "note" to x_note passed it with (\d+) of \1 joined rows\..* setting FetchJoinRowLimit\.`,
);

// Orders and notes of one customer, read by a page, the portal Web API and the direct Web API of one runtime.
async function start(t, { innerError = true, observed } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'fetch-join-limit-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  inventedSecret(t, SECRET);
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  const setting = (name, value) => `- adx_name: ${name}\n  adx_value: "${value}"`;
  const files = {
    'website.yml': `adx_websiteid: ${id(9, 1)}\nadx_name: Contoso`,
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html': `<main>{% fetchxml q %}${joined()}{% endfetchxml %}rows={{ q.results.entities.size }}</main>`,
    'sitesetting.yml': [
      ...['x_order', 'x_note'].flatMap((name) => [
        setting(`Webapi/${name}/enabled`, 'true'),
        setting(`Webapi/${name}/fields`, `${name}id,x_customerid`),
      ]),
      setting('Webapi/error/innererror', innerError),
    ].join('\n'),
  };
  for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(sourceDir, file), text);
  const app = await createSimulator({
    sourceDir,
    watch: false,
    projectRoot: root,
    ...(observed ? { observed: { evidence: 'Invented fixture', ...observed } } : {}),
    dataverse: {
      enabled: true,
      port: 0,
      tls: false,
      tds: { enabled: false },
      applications: [
        { appId: APP, displayName: 'Contoso', secretEnvironmentVariable: SECRET, roles: ['System Administrator'] },
      ],
    },
    initial: {
      mappings: { x_order: table('x_order'), x_note: table('x_note') },
      tables: { x_order: rowsOf('x_order', 2), x_note: rowsOf('x_note', 3) },
      permissions: ['x_order', 'x_note'].map(globalRead),
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured', platformOverrides: { FetchJoinRowLimit: LIMIT } },
    },
  });
  owned.add(() => app.close());
  const headers = signInHeaders(app, id(8, 1), { roles: ['Reader'] });
  const status = await (await fetch(`${app.url}/_sim/api/status`)).json();
  const { origin, authority } = app.dataverse;
  const authorization = `Bearer ${await accessToken({ origin, authority }, APP, SECRET)}`;
  const query = `x_orders?fetchXml=${encodeURIComponent(joined())}`;
  const answer = async (url, options) => {
    const response = await fetch(url, options);
    return { status: response.status, body: await response.json() };
  };
  return {
    portalApi: () => answer(`${app.url}/_api/${query}`, { headers }),
    directApi: () => answer(`${origin}/api/data/v9.2/${query}`, { headers: { authorization } }),
    page: async () => /<main>([^]*?)<\/main>/.exec(await (await fetch(`${app.url}/`, { headers })).text())[1],
    raise: (value) =>
      answer(`${app.url}/_sim/api/platform-settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-sim-csrf': status.csrf },
        body: JSON.stringify({ FetchJoinRowLimit: value }),
      }),
    diagnostics: async () => {
      const listed = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return listed.diagnostics ?? listed;
    },
  };
}

test('a read that passes the join limit names the link, its rows and the setting, and passes once the setting is raised', async (t) => {
  const site = await start(t);
  const portal = await site.portalApi();
  assert.equal(portal.status, 400);
  assert.match(portal.body.error.innererror.message, NAMED);
  // The page prints the text of the portal; the finding below names the link and the setting.
  assert.equal(await site.page(), 'rows=Liquid error: Exception has been thrown by the target of an invocation.');
  const direct = await site.directApi();
  assert.equal(direct.status, 400);
  assert.match(direct.body.error.message, NAMED);

  const fields = { link: 'note', table: 'x_note', limit: LIMIT, setting: 'FetchJoinRowLimit' };
  const reported = (await site.diagnostics()).filter((entry) => entry.link === 'note');
  assert.deepEqual(reported.map(({ code, path: page, requestPath }) => [code, page ?? requestPath]).sort(), [
    ['DATAVERSE_API', '/api/data/v9.2/x_orders'],
    ['FETCH_JOIN_LIMIT_EXCEEDED', '/'],
    ['FETCH_JOIN_LIMIT_EXCEEDED', '/_api/x_orders'],
  ]);
  for (const entry of reported) {
    assert.deepEqual(Object.fromEntries(Object.keys(fields).map((key) => [key, entry[key]])), fields);
    assert.ok(entry.joinRows > LIMIT);
    assert.equal(entry.linkRows, entry.joinRows);
    if (entry.code === 'FETCH_JOIN_LIMIT_EXCEEDED') assert.match(entry.message, NAMED);
  }

  assert.equal((await site.raise(JOINED)).status, 200);
  assert.equal((await site.portalApi()).body.value.length, ROWS);
  assert.equal(await site.page(), `rows=${ROWS}`);
  assert.equal((await site.directApi()).body.value.length, ROWS);
});

// @test-kind security: where a site hides error detail, the join limit adds none to what a visitor reads
test('a site that hides error detail keeps the join, its rows and the setting out of the visitor answers', async (t) => {
  const site = await start(t, {
    innerError: false,
    observed: { liquidFetchExecution: 'lazy-query-drop', liquidFetchErrorMessage: 'target-invocation' },
  });
  const { status, body } = await site.portalApi();
  assert.equal(status, 400);
  assert.deepEqual(body, {
    error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x0' },
  });
  assert.equal(await site.page(), 'rows=Liquid error: Exception has been thrown by the target of an invocation.');
  const paths = (await site.diagnostics())
    .filter((entry) => entry.code === 'FETCH_JOIN_LIMIT_EXCEEDED')
    .map((entry) => entry.path);
  assert.deepEqual(paths.sort(), ['/', '/_api/x_orders'], 'the developer still finds the link in the diagnostics');
});

// Orders a visitor reads through memberships of the order's team: the permission adds the membership join.
function scopedStore(limit) {
  return new DataStore({
    state: {
      mappings: { x_order: table('x_order'), x_note: table('x_note'), x_member: table('x_member') },
      tables: {
        x_order: rowsOf('x_order', 2, () => ({ x_teamid: 'team' })),
        x_note: rowsOf('x_note', 3),
        x_member: rowsOf('x_member', 4, (n) => ({ x_teamid: 'team', x_contactid: n ? 'other' : 'visitor' })),
      },
      permissions: [
        { ...globalRead('x_member'), scope: 'contact', field: 'x_contactid' },
        {
          ...globalRead('x_order'),
          scope: 'parent',
          parentPermissionId: 'x_member',
          relationship: { entity: 'x_member', from: 'x_teamid', to: 'x_teamid', many: true },
        },
        globalRead('x_note'),
      ],
      settings: { permissionMode: 'enforce', fetchJoinRowLimit: limit },
    },
  });
}
const refusal = (source, limit) => {
  try {
    scopedStore(limit).fetchXml(source, { contactId: 'visitor', roles: ['Reader'] }, { portalRequest: true });
  } catch (error) {
    return error;
  }
  return assert.fail('the join limit refuses the query');
};

// @test-kind security: joins of table permissions read rows the visitor may not see, so their names and counts stay local
test('a visitor reads no row count of a permission join and not its name', () => {
  const authored = refusal(joined(), LIMIT);
  assert.match(authored.message, /the link "note" to x_note passed it\. Narrow/);
  assert.equal(authored.details.permissionDiagnostic.link, 'note');
  assert.equal(authored.details.permissionDiagnostic.permissionLink, false);

  const plain = '<fetch><entity name="x_order"><attribute name="x_orderid"/></entity></fetch>';
  const generated = refusal(plain, 5);
  const { link, permissionLink, joinRows, message } = generated.details.permissionDiagnostic;
  assert.equal(permissionLink, true);
  assert.ok(joinRows > 5);
  assert.match(message, /x_member passed it with \d+ of \d+ joined rows/);
  assert.match(generated.message, /a link named in the diagnostics passed it\. Narrow/);
  assert.ok(!generated.message.includes('x_member'));
  assert.ok(!generated.message.includes(link));
  assert.deepEqual(generated.message.match(/\d+/g), ['5'], 'the limit is the only number');
});

// @test-kind security: an inline Liquid error is HTML, so an alias from the query must not carry markup into it
test('an alias that is no plain name is not repeated in the error', () => {
  const error = refusal(joined('&lt;img src=x&gt;'), LIMIT);
  assert.match(error.message, /the link to x_note passed it/);
  assert.ok(!error.message.includes('<'));
});
