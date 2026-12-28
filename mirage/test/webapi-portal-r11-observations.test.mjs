// @test-kind observation: paqvilo-developer webapi-contract-parity dec17-portal round 11 recordings on the spare site (r11-spare-fields-spelling-ab-1797694779138, r11-spare-setting-name-case-ab-1797696113335, r11-spare-setting-value-case-ab-1797696793838, r11-spare-bind-forms-ab-1797695717915), each answer cited at its test; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const R = (n) => `0dec1911-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LAMP = R(1);
const ROOM = R(2);
const OTHER_ROOM = R(3);
const VISITOR = R(9);

const schema = () => ({
  x_lamp: {
    entitySet: 'x_lamps',
    idColumn: 'x_lampid',
    nameColumn: 'x_title',
    // The Solution declares every column (an export), so a listed name the table lacks is known to be absent.
    schemaComplete: true,
    fields: {
      x_title: { dataverseType: 'nvarchar' },
      x_watts: { dataverseType: 'int' },
      x_room: { dataverseType: 'lookup', targets: ['x_room'] },
    },
    relationships: { x_room: { entity: 'x_room', from: 'x_room', to: 'x_roomid', many: false } },
  },
  x_room: { entitySet: 'x_rooms', idColumn: 'x_roomid', nameColumn: 'x_label', fields: { x_label: {} } },
  x_shed: { entitySet: 'x_sheds', idColumn: 'x_shedid', nameColumn: 'x_label', fields: { x_label: {} } },
});

const OBSERVED = {
  webApiErrorDetails: 'odata-wrapper',
  webApiCdsErrorCode: 'cdscode',
  webApiReferenceErrors: 'unexpected',
  evidence: 'Invented loopback fixture for the dec17-portal round 11 recordings.',
};

// A lamp site with the given Web API settings; the visitor's role may do everything on x_lamp and x_room and has no
// permission on x_shed.
async function lampSite(t, settings) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-r11-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'website.yml'), `adx_websiteid: ${R(100)}\nadx_name: Lamps`);
  await fs.writeFile(
    path.join(dir, 'sitesetting.yml'),
    Object.entries(settings)
      .map(
        ([name, value], index) =>
          `- adx_sitesettingid: ${R(200 + index)}\n  adx_name: ${name}\n  adx_value: ${JSON.stringify(value)}`,
      )
      .join('\n'),
  );
  const everything = ['read', 'update', 'create', 'delete', 'append', 'appendTo'];
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: dir,
      stateFile: path.join(dir, 'state.json'),
      watch: false,
      observed: OBSERVED,
      initial: {
        version: 1,
        mappings: schema(),
        tables: {
          x_lamp: [{ x_lampid: LAMP, x_title: 'Desk lamp', x_watts: 40 }],
          x_room: [
            { x_roomid: ROOM, x_label: 'Study' },
            { x_roomid: OTHER_ROOM, x_label: 'Hall' },
          ],
          x_shed: [{ x_shedid: R(4), x_label: 'Shed' }],
          contact: [{ contactid: VISITOR, fullname: 'Invented Visitor' }],
        },
        permissions: ['x_lamp', 'x_room'].map((entity) => ({
          id: entity,
          entity,
          scope: 'global',
          roles: ['Member'],
          operations: everything,
        })),
        settings: { permissionMode: 'enforce' },
        simulator: { mode: 'local', pageMode: 'local', live: { origin: null }, endpoints: [] },
      },
    }),
  );
  const { cookie } = signInHeaders(app, VISITOR, { roles: ['Member'] });
  const token = /value="([^"]+)"/.exec(
    await (await fetch(`${app.url}/_layout/tokenhtml`, { headers: { cookie } })).text(),
  )[1];
  return async (method, route, body) => {
    const response = await fetch(app.url + route, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        cookie,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(method === 'GET' ? {} : { __RequestVerificationToken: token }),
      },
    });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
}

const LAMPS = { 'Webapi/x_lamp/enabled': 'true', 'Webapi/x_room/enabled': 'true', 'Webapi/x_room/fields': 'x_label' };
const notEnabled = (column) => ({
  status: 403,
  json: { error: { code: '90040101', message: `Attribute ${column} in table x_lamp is not enabled for Web Api.` } },
});
const unexpected = (status) => ({
  status,
  json: { error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' } },
});
const context = (answer) => answer.json['@odata.context'].replace(/^.*#/, '');

// r11-spare-fields-spelling-ab-1797694779138 stages spaces, empty and unknown (a and b): names with spaces around them,
// an empty entry and a trailing comma are read as the names; a listed name that is no column is left out of a
// select-less read (context and row) and a create naming it fails in Dataverse, 400 9004010D cdscode 0x80048d19.
test('the fields list tolerates spaces and empty entries and drops a name that is no column', async (t) => {
  const call = await lampSite(t, { ...LAMPS, 'Webapi/x_lamp/fields': 'x_title, x_watts ,,x_nosuch,' });
  const list = await call('GET', '/_api/x_lamps');
  assert.equal(list.status, 200);
  assert.equal(context(list), 'x_lamps(x_title,x_watts)');
  assert.equal('x_nosuch' in list.json.value[0], false);
  const keyed = await call('GET', `/_api/x_lamps(${LAMP})`);
  assert.equal(context(keyed), 'x_lamps(x_title,x_watts)/$entity');
  assert.equal((await call('GET', `/_api/x_lamps(${LAMP})?$select=x_watts`)).status, 200);
  assert.deepEqual(await call('POST', '/_api/x_lamps', { x_title: 'Lamp', x_nosuch: 'x' }), {
    status: 400,
    json: { error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x80048d19' } },
  });
  const unlisted = await lampSite(t, { ...LAMPS, 'Webapi/x_lamp/fields': 'x_title' });
  assert.deepEqual(
    (await unlisted('POST', '/_api/x_lamps', { x_title: 'Lamp', x_nosuch: 'x' })).json.error.code,
    '90040101',
  );
});

// r11-spare-fields-spelling-ab-1797694779138 stage upper (a and b) and every phase: the list matches names exactly, so a
// list naming the columns in another case refuses a select-less read naming the real column (403 90040101), and
// $select=<name in another case> is no column (400 9004010A) whatever the list names.
test('a name in another case lists nothing and selects no column', async (t) => {
  const upper = await lampSite(t, { ...LAMPS, 'Webapi/x_lamp/fields': 'X_TITLE,X_Watts' });
  assert.deepEqual(await upper('GET', '/_api/x_lamps'), notEnabled('x_title'));
  assert.deepEqual(await upper('GET', `/_api/x_lamps(${LAMP})`), notEnabled('x_title'));
  assert.deepEqual(await upper('GET', `/_api/x_lamps(${LAMP})?$select=X_TITLE`), unexpected(400));
  const plain = await lampSite(t, { ...LAMPS, 'Webapi/x_lamp/fields': 'x_title' });
  assert.deepEqual(await plain('GET', `/_api/x_lamps(${LAMP})?$select=X_TITLE`), unexpected(400));
});

// r11-spare-setting-name-case-ab-1797696113335 (WebApi/, webapi/, WEBAPI/.../ENABLED and the table name in another case:
// each stage answered 403 90040120 for the table without permission) and r11-spare-setting-value-case-ab-1797696793838
// (True, TRUE and " true " the same; 1 and yes left 404 9004010C for ten minutes each).
test('a Web API setting is found by its name in any case and is on for true in any case', async (t) => {
  const read = '/_api/x_sheds?$select=x_label';
  const refused = { error: { code: '90040120', message: "You don't have permission to read the x_shed table." } };
  for (const name of [
    'WebApi/x_shed/enabled',
    'webapi/x_shed/enabled',
    'WEBAPI/X_SHED/ENABLED',
    'Webapi/X_Shed/enabled',
  ]) {
    const call = await lampSite(t, { ...LAMPS, [name]: 'true', 'Webapi/x_shed/fields': 'x_label' });
    assert.deepEqual(await call('GET', read), { status: 403, json: refused }, name);
  }
  for (const value of ['True', 'TRUE', ' true ']) {
    const call = await lampSite(t, { ...LAMPS, 'Webapi/x_shed/enabled': value, 'Webapi/x_shed/fields': 'x_label' });
    assert.equal((await call('GET', read)).status, 403, JSON.stringify(value));
  }
  for (const value of ['1', 'yes']) {
    const call = await lampSite(t, { ...LAMPS, 'Webapi/x_shed/enabled': value, 'Webapi/x_shed/fields': 'x_label' });
    assert.equal((await call('GET', read)).json.error.code, '9004010C', value);
  }
});

// r11-spare-bind-forms-ab-1797695717915 bind-value-forms (before, listed.a, listed.b, restored): a relative reference is
// read only as /<set>(<id>); without the leading slash, with the /_api/ prefix, or with the key in braces or quotes it
// answers 500 9004010A, also while the lookup is not listed, and the row keeps its lookup.
test('an @odata.bind is read only in the /<set>(<id>) form', async (t) => {
  const forms = [`x_rooms(${ROOM})`, `/_api/x_rooms(${ROOM})`, `/x_rooms({${ROOM}})`, `/x_rooms('${ROOM}')`];
  for (const fields of ['x_title,x_room', 'x_title']) {
    const call = await lampSite(t, { ...LAMPS, 'Webapi/x_lamp/fields': fields });
    for (const form of forms)
      assert.deepEqual(
        await call('PATCH', `/_api/x_lamps(${LAMP})`, { 'x_room@odata.bind': form }),
        unexpected(500),
        `${fields} ${form}`,
      );
  }
  const call = await lampSite(t, { ...LAMPS, 'Webapi/x_lamp/fields': 'x_title,x_room' });
  assert.equal(
    (await call('PATCH', `/_api/x_lamps(${LAMP})`, { 'x_room@odata.bind': `/x_rooms(${OTHER_ROOM})` })).status,
    204,
  );
  const read = await call('GET', `/_api/x_lamps(${LAMP})?$select=x_title&$expand=x_room($select=x_label)`);
  assert.equal(read.json.x_room.x_label, 'Hall');
});
