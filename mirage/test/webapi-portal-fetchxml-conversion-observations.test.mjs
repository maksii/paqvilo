// @test-kind observation: dec17-portal r6-spare-fetch-a-1797654827444 and r6-spare-fetch-b-1797654899301 (paqvilo-developer webapi-contract-parity), both runs identical: portal FetchXML conversion faults answer 500 9004010A before the column checks (an unlisted date column with a date that does not parse too), next-x-days 0 on an unlisted column answers its 403, and paging cookie faults answer 400 9004010D cdscode 0x80040201 and 0x80041129; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec1906-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETTINGS = { 'Webapi/x_job/enabled': 'true', 'Webapi/x_job/fields': 'x_title,x_size' };
const state = () => ({
  mappings: {
    x_job: {
      entitySet: 'x_jobs',
      idColumn: 'x_jobid',
      nameColumn: 'x_title',
      fields: {
        x_title: { dataverseType: 'nvarchar', maxLength: 100 },
        x_size: { dataverseType: 'int' },
        x_due: { dataverseType: 'datetime' },
      },
    },
  },
  tables: { x_job: [{ x_jobid: G(1), x_title: 'Job one', x_size: 1 }] },
  permissions: [{ id: 'jobs', entity: 'x_job', scope: 'global', roles: ['Member'], operations: ['read'] }],
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles: ['Member'] },
    live: {},
    endpoints: [],
  },
});
const mine = '<condition attribute="x_title" operator="like" value="Job%"/>';
const title = '<attribute name="x_title"/>';
const where = (...conditions) => `<filter>${mine}${conditions.join('')}</filter>`;
const query = (body, fetch = '<fetch>') =>
  '/_api/x_jobs?fetchXml=' + encodeURIComponent(`${fetch}<entity name="x_job">${body}</entity></fetch>`);
const UNEXPECTED = { code: '9004010A', message: 'An unexpected error occurred while processing the request' };
const cds = (cdscode) => ({ code: '9004010D', message: 'Common Data Service error occurred.', cdscode });

test('portal FetchXML conversion faults answer 500 9004010A, also on an unlisted column', async (t) => {
  const call = await startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'fetch-conversion' });
  for (const [label, body, fetch] of [
    ['unknown operator', title + where('<condition attribute="x_title" operator="bogus" value="x"/>')],
    ['literal type', title + where('<condition attribute="x_size" operator="eq" value="abc"/>')],
    ['descending', title + '<order attribute="x_title" descending="yes"/>' + where()],
    ['aggregate alias', '<attribute name="x_size" aggregate="sum"/>' + where(), '<fetch aggregate="true">'],
    ['unknown attribute', title + '<attribute name="x_nosuch"/>' + where()],
    ['unknown condition column', title + where('<condition attribute="x_nosuch" operator="eq" value="x"/>')],
    [
      'between one value',
      title + where('<condition attribute="x_size" operator="between"><value>1</value></condition>'),
    ],
    ['unlisted date', title + where('<condition attribute="x_due" operator="on" value="notadate"/>')],
  ]) {
    const answer = await call(query(body, fetch));
    assert.equal(answer.status, 500, `${label}: ${JSON.stringify(answer.json)}`);
    assert.deepEqual(answer.json, { error: UNEXPECTED }, label);
  }
  // A value the conversion reads keeps the column check first.
  const unlisted = await call(query(title + where('<condition attribute="x_due" operator="next-x-days" value="0"/>')));
  assert.equal(unlisted.status, 403, JSON.stringify(unlisted.json));
  assert.equal(unlisted.json.error.code, '90040101');
  const valid = await call(query(title + '<order attribute="x_title" descending="true"/>' + where()));
  assert.equal(valid.status, 200, JSON.stringify(valid.json));
});

test('portal FetchXML paging cookie faults answer 400 9004010D with the Dataverse code', async (t) => {
  const call = await startPortalSite(t, { settings: SETTINGS, initial: state(), name: 'fetch-cookie' });
  const ordered = title + '<order attribute="x_title"/>' + where();
  const paged = (cookie) => `<fetch count="1" page="2" paging-cookie="${cookie}">`;
  for (const [cookie, code] of [
    ['&lt;cookie page=&quot;1&quot;&gt;&lt;x_title last=&quot;x&quot;', '0x80040201'],
    [
      '&lt;cookie page=&quot;1&quot;&gt;&lt;x_size last=&quot;1&quot; first=&quot;1&quot; /&gt;&lt;/cookie&gt;',
      '0x80041129',
    ],
  ]) {
    const answer = await call(query(ordered, paged(cookie)));
    assert.equal(answer.status, 400, JSON.stringify(answer.json));
    assert.deepEqual(answer.json, { error: cds(code) });
  }
});

// @test-kind observation: dec17-portal r6-spare-fetch-config-ab-1797657358485 after.a and after.b (paqvilo-developer webapi-contract-parity), with a date column listed and Webapi/error/innererror on: the 500 conversion faults still carry no inner error, next-x-days 0 answers 400 cdscode 0x80040203 "The condition value should be greater than zero.", and the paging cookie faults carry their Dataverse message as the inner error
test('with inner errors on, portal FetchXML conversion faults carry none and Dataverse faults carry their message', async (t) => {
  const settings = { ...SETTINGS, 'Webapi/x_job/fields': 'x_title,x_size,x_due', 'Webapi/error/innererror': 'true' };
  const call = await startPortalSite(t, { settings, initial: state(), name: 'fetch-inner' });
  for (const body of [
    title + where('<condition attribute="x_title" operator="bogus" value="x"/>'),
    title + where('<condition attribute="x_due" operator="on" value="notadate"/>'),
    title + '<attribute name="x_nosuch"/>' + where(),
  ]) {
    const answer = await call(query(body));
    assert.equal(answer.status, 500, JSON.stringify(answer.json));
    assert.deepEqual(answer.json, { error: UNEXPECTED });
  }
  const inner = (code, message) => ({ error: { ...cds(code), innererror: { code, message } } });
  const zero = await call(query(title + where('<condition attribute="x_due" operator="next-x-days" value="0"/>')));
  assert.equal(zero.status, 400, JSON.stringify(zero.json));
  assert.deepEqual(zero.json, inner('0x80040203', 'The condition value should be greater than zero.'));
  const ordered = title + '<order attribute="x_title"/>' + where();
  const paged = (cookie) => `<fetch count="1" page="2" paging-cookie="${cookie}">`;
  for (const [cookie, code, message] of [
    [
      '&lt;cookie page=&quot;1&quot;&gt;&lt;x_title last=&quot;x&quot;',
      '0x80040201',
      'Malformed XML in the Paging Cookie',
    ],
    [
      '&lt;cookie page=&quot;1&quot;&gt;&lt;x_size last=&quot;1&quot; first=&quot;1&quot; /&gt;&lt;/cookie&gt;',
      '0x80041129',
      'Paging Cookie And Query Do Not Match. The counts are not equal.',
    ],
  ]) {
    const answer = await call(query(ordered, paged(cookie)));
    assert.equal(answer.status, 400, JSON.stringify(answer.json));
    assert.deepEqual(answer.json, inner(code, message));
  }
});
