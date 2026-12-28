// @test-kind contract: the local host's own administration, sign-in and start-up paths keep their values and stay usable after an unusual input or a failure
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { importPortal } from '../lib/importer.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const G = (n) => `74000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VISITOR = G(1);
const SOURCE = {
  'website.yml': `adx_websiteid: ${G(2)}\nadx_name: Invented site`,
  'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
  'sitesetting.yml': [
    '- adx_name: Webapi/thing/enabled\n  adx_value: "true"',
    '- adx_name: Webapi/thing/fields\n  adx_value: "thingid,name,big,dec"',
  ].join('\n'),
};

async function source(t, files = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-host-guards-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  for (const [name, body] of Object.entries({ ...SOURCE, ...files }))
    await fs.writeFile(path.join(sourceDir, name), body);
  return { root, sourceDir };
}
async function host(t, { files, ...options } = {}) {
  const { root, sourceDir } = await source(t, files);
  const field = (dataverseType) => ({ dataverseType });
  const app = await createSimulator({
    sourceDir,
    projectRoot: root,
    port: 0,
    watch: false,
    stateFile: path.join(root, 'state.json'),
    initial: {
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        thing: {
          entitySet: 'things',
          idColumn: 'thingid',
          nameColumn: 'name',
          fields: { name: field('nvarchar'), big: field('bigint'), dec: field('decimal') },
        },
      },
      tables: { contact: [{ contactid: VISITOR, fullname: 'Invented visitor' }], thing: [] },
      permissions: [
        { id: 'things', entity: 'thing', scope: 'global', roles: ['Reader'], operations: ['read', 'create'] },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { id: null, roles: [] },
        endpoints: [],
        permissionSource: 'configured',
      },
    },
    ...options,
  });
  ownedFixture(t).add(() => app.close());
  const admin = (method, route, body) =>
    fetch(`${app.adminOrigin}/_sim/api${route}`, {
      method,
      headers: { 'x-sim-csrf': app.csrf, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  return { app, root, admin };
}

test('an exported state imports with every digit of its bigint and decimal values', async (t) => {
  const { app, admin } = await host(t);
  const headers = { ...signInHeaders(app, VISITOR, { roles: ['Reader'] }), 'content-type': 'application/json' };
  const created = await fetch(app.url + '/_api/things', {
    method: 'POST',
    headers: { ...headers, __RequestVerificationToken: app.portalToken },
    body: '{"name":"exact","big":9007199254740993,"dec":12345678901.1234567891}',
  });
  assert.equal(created.status, 204, await created.text());
  const values = async () => {
    const text = await (await fetch(app.url + '/_api/things?$select=big,dec', { headers })).text();
    return ['big', 'dec'].map((name) => new RegExp(`"${name}": ?([\\d.]+)`).exec(text)?.[1]);
  };
  const before = await values();
  assert.equal(before[0], '9007199254740993');
  const exported = await (await admin('GET', '/state/export')).text();
  const imported = await admin('POST', '/state/import', exported);
  assert.equal(imported.status, 200, await imported.text());
  assert.deepEqual(await values(), before);
});

test('an endpoint list with an entry that is no object is refused and the site keeps answering', async (t) => {
  const { app, admin } = await host(t);
  for (const [id, endpoints] of [
    ['null-entry', [null]],
    ['text-entry', ['/local']],
    ['no-list', { path: '/local' }],
  ]) {
    await (await admin('POST', '/presets', { id, name: id, endpoints })).arrayBuffer();
    const applied = await admin('POST', `/presets/${id}/apply`, {});
    assert.equal(applied.status, 400);
    assert.match((await applied.json()).error.message, /endpoints must/);
  }
  const state = await (await admin('GET', '/state/export')).json();
  state.simulator.endpoints = [null];
  const imported = await admin('POST', '/state/import', state);
  assert.equal(imported.status, 400);
  assert.match((await imported.json()).error.message, /endpoints must contain endpoint objects/);
  assert.equal((await fetch(app.url + '/')).status, 200);
});

test('a persona signs in to a page whose path has characters a header cannot hold', async (t) => {
  const { app, admin } = await host(t);
  const catalog = {
    version: 1,
    groups: [{ id: 'g', label: 'Invented' }],
    personas: [{ key: 'visitor', contactId: VISITOR, label: 'Visitor', group: 'g' }],
  };
  const stored = await admin('PUT', '/persona-catalog', {
    expectedDigest: createHash('sha256').update('null').digest('hex'),
    catalog,
  });
  assert.equal(stored.status, 200, await stored.text());
  for (const route of ['/_sim/sign-in', '/signin']) {
    const response = await fetch(app.url + route, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        __RequestVerificationToken: app.portalToken,
        personaKey: 'visitor',
        ReturnUrl: '/дякую/?name=é',
      }),
    });
    assert.equal(response.status, 302, route);
    assert.equal(response.headers.get('location'), app.url + '/%D0%B4%D1%8F%D0%BA%D1%83%D1%8E/?name=%C3%A9');
  }
});

test('a configuration change that cannot be saved keeps the reported permission model in force', async (t) => {
  const { admin, root } = await host(t);
  const model = async () => (await (await admin('GET', '/state?summary=1')).json()).status.permissionModel.source;
  assert.equal(await model(), 'configured');
  await fs.appendFile(path.join(root, 'state.json'), '\n ');
  const changed = await admin('PATCH', '/config', { permissionSource: 'exported' });
  assert.equal(changed.status, 409, await changed.text());
  assert.equal(await model(), 'configured');
});

test('names that YAML reads as numbers or booleans stay the text of the export', async (t) => {
  const { sourceDir } = await source(t, {
    'webrole.yml': [
      `- adx_name: Members\n  adx_webroleid: ${G(20)}`,
      `- adx_name: 2026\n  adx_webroleid: ${G(21)}`,
      `- adx_name: 1.10\n  adx_webroleid: ${G(22)}`,
      `- adx_name: true\n  adx_webroleid: ${G(23)}`,
      `- adx_name: 3.10\n  adx_webroleid: ${G(24)}\n  adx_name: 4.20`,
    ].join('\n'),
    '007.serverlogic.yml': `adx_serverlogicid: ${G(30)}\nadx_name: 007`,
    '007.js': 'function get() { return "ok"; }',
  });
  const portal = await importPortal(sourceDir);
  const named = (kind) => portal.records.filter((record) => record.kind === kind).map((record) => record.name);
  assert.deepEqual(named('webrole').sort(), ['1.10', '2026', '4.20', 'Members', 'true']);
  assert.deepEqual(
    portal.serverLogics.map((logic) => logic.name),
    ['007'],
  );
});

test('a site with a numeric web role name answers pages and the administration API', async (t) => {
  const { app, admin } = await host(t, {
    files: {
      'webrole.yml': `- adx_name: Members\n  adx_webroleid: ${G(20)}\n- adx_name: 2026\n  adx_webroleid: ${G(21)}`,
    },
  });
  assert.equal((await fetch(app.url + '/')).status, 200);
  assert.equal((await admin('GET', '/state?summary=1')).status, 200);
});

test('a start that fails leaves nothing of the failed runtime reachable', async (t) => {
  const { root, sourceDir } = await source(t);
  const start = () =>
    createSimulator({ sourceDir, projectRoot: root, port: 0, watch: false, preset: 'invented-missing' });
  await assert.rejects(start(), /preset/i);
  // The first failure also fills module-level caches; from then on a failed start must add nothing.
  const reachable = () => v8.queryObjects(DataStore, { format: 'count' });
  const before = reachable();
  for (let run = 0; run < 3; run++) await assert.rejects(start(), /preset/i);
  assert.ok(reachable() <= before, 'the stores of failed starts are collected');
});

// @test-kind security: a request value never reaches a response header with characters that split or break the header
test('a captcha identifier with header characters does not break the audio answer', async (t) => {
  const { app } = await host(t);
  for (const guid of ['a%0d%0ab', '%D0%B9%D0%B9', 'a%22%3Bb']) {
    const audio = await fetch(`${app.url}/Telerik.Web.UI.WebResource.axd?type=cah&guid=${guid}`);
    assert.equal(audio.status, 200, guid);
    assert.match(audio.headers.get('content-disposition'), /^attachment; filename=RadCaptcha_Audio_[\w-]*\.wav$/);
    await audio.arrayBuffer();
  }
});
