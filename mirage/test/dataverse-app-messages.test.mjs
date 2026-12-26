// @test-kind security: report messages refuse a report the caller cannot read or write, with the Web API 403 of that report
// Report messages (dataverse-app-messages.mjs) through the Web API as an admin application and as a Basic User application. The
// admin answers keep their values. A Basic User gets the Web API refusal for an admin-owned report, and its categories stay as they were.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { webApiCall } from './support/dataverse-fixtures.mjs';

const ADMIN_APP = '11111111-1111-4111-8111-111111111111';
const BASIC_APP = '12121212-1212-4121-8121-121212121212';
const ADMIN_SECRET = 'PAQVILO_REPORT_ADMIN_SECRET';
const BASIC_SECRET = 'PAQVILO_REPORT_BASIC_SECRET';
const BODY = '<Report>SALARY QUERY</Report>';

describe('report messages', () => {
  let server, store, tokens, reportId;

  async function bearer(appId, secret) {
    const response = await fetch(`${server.origin}/${server.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: appId,
        client_secret: secret,
        scope: `${server.origin}/.default`,
      }),
    });
    return (await response.json()).access_token;
  }

  async function request(who, method, path, body) {
    const headers = {
      authorization: `Bearer ${tokens[who]}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json', prefer: 'return=representation' }),
    };
    return webApiCall(server.origin, 'v9.2', method, path, headers, body);
  }

  const categories = () =>
    store
      .tableRows('reportcategory')
      .filter((row) => String(row.reportid).toLowerCase() === reportId)
      .map((row) => row.categorycode)
      .sort((a, b) => a - b);

  before(async () => {
    process.env[ADMIN_SECRET] = 'report-admin-secret';
    process.env[BASIC_SECRET] = 'report-basic-secret';
    store = await new DataStore({ state: emptyState() }).init();
    const settings = dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: ADMIN_APP,
          displayName: 'Report admin',
          secretEnvironmentVariable: ADMIN_SECRET,
          roles: ['System Administrator'],
        },
        {
          appId: BASIC_APP,
          displayName: 'Report basic',
          secretEnvironmentVariable: BASIC_SECRET,
          roles: ['Basic User'],
        },
      ],
    });
    server = await startDataverseApi({ store, settings, log: () => {} });
    tokens = {
      admin: await bearer(ADMIN_APP, 'report-admin-secret'),
      basic: await bearer(BASIC_APP, 'report-basic-secret'),
    };
    const created = await request('admin', 'POST', 'reports', { name: 'Payroll', bodytext: BODY, reporttypecode: 1 });
    assert.equal(created.status, 201, created.text);
    reportId = created.json.reportid.toLowerCase();
    const seeded = await request('admin', 'POST', 'SetReportRelated', {
      ReportId: reportId,
      Entities: [],
      Categories: [1, 2],
      Visibility: [],
    });
    assert.equal(seeded.status, 204, seeded.text);
  });

  after(async () => {
    delete process.env[ADMIN_SECRET];
    delete process.env[BASIC_SECRET];
    await server?.close();
  });

  it('DownloadReportDefinition answers an admin with the definition of the report', async () => {
    const response = await request(
      'admin',
      'GET',
      `reports(${reportId})/Microsoft.Dynamics.CRM.DownloadReportDefinition()`,
    );
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.BodyText, BODY);
  });

  it('GetReportHistoryLimit answers an admin with the stand-in limit of 0', async () => {
    const response = await request(
      'admin',
      'GET',
      `reports(${reportId})/Microsoft.Dynamics.CRM.GetReportHistoryLimit()`,
    );
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.HistoryLimit, 0);
  });

  // @test-kind observation: operations-functions GetReportHistoryLimit.report.empty.absent names the table by its schema name
  it('GetReportHistoryLimit refuses an absent report naming the table Report', async () => {
    const absent = '0f0e0d0c-0b0a-4909-8807-060504030201';
    const response = await request('admin', 'GET', `reports(${absent})/Microsoft.Dynamics.CRM.GetReportHistoryLimit()`);
    assert.equal(response.status, 404, response.text);
    assert.match(response.json.error.message, new RegExp(`^Entity 'Report' With Id = ${absent} Does Not Exist`));
  });

  it('SetReportRelated stores the categories of the report for an admin', async () => {
    const response = await request('admin', 'POST', 'SetReportRelated', {
      ReportId: reportId,
      Entities: [],
      Categories: [3],
      Visibility: [],
    });
    assert.equal(response.status, 204, response.text);
    assert.deepEqual(categories(), [3]);
  });

  it('a Basic User cannot download the definition of an admin-owned report: the message answers the Web API 403', async () => {
    const direct = await request('basic', 'GET', `reports(${reportId})?$select=name`);
    assert.equal(direct.status, 403, direct.text);
    const response = await request(
      'basic',
      'GET',
      `reports(${reportId})/Microsoft.Dynamics.CRM.DownloadReportDefinition()`,
    );
    assert.equal(response.status, 403, response.text);
    assert.equal(response.json.error.code, direct.json.error.code);
    assert.doesNotMatch(response.text, /SALARY QUERY/);
  });

  it('a Basic User cannot read the history limit of an admin-owned report: the message answers the Web API 403', async () => {
    const direct = await request('basic', 'GET', `reports(${reportId})?$select=name`);
    const response = await request(
      'basic',
      'GET',
      `reports(${reportId})/Microsoft.Dynamics.CRM.GetReportHistoryLimit()`,
    );
    assert.equal(response.status, 403, response.text);
    assert.equal(response.json.error.code, direct.json.error.code);
  });

  it('a Basic User cannot set the categories of an admin-owned report: SetReportRelated answers 403 and changes no category', async () => {
    const direct = await request('basic', 'GET', `reports(${reportId})?$select=name`);
    const before = categories();
    const response = await request('basic', 'POST', 'SetReportRelated', {
      ReportId: reportId,
      Entities: [],
      Categories: [4],
      Visibility: [],
    });
    assert.equal(response.status, 403, response.text);
    assert.equal(response.json.error.code, direct.json.error.code);
    assert.deepEqual(categories(), before);
  });

  // @test-kind contract: RemoveAppComponents takes the component references that AddAppComponents takes; another match than by id and type is not captured
  it('RemoveAppComponents removes what AddAppComponents added, by the same reference, from that app only', async () => {
    const id = (n) => `13131313-1313-4131-8131-${String(n).padStart(12, '0')}`;
    const typed = (table) => ({ '@odata.type': `Microsoft.Dynamics.CRM.${table}` });
    const references = [
      ['a view', { ...typed('savedquery'), savedqueryid: id(1) }],
      ['a form', { ...typed('systemform'), formid: id(2) }],
      ['a flow', { ...typed('workflow'), workflowid: id(3) }],
    ];
    await store.transact(() => {
      const { tables } = store.state;
      (tables.savedquery ??= []).push({ savedqueryid: id(1), name: 'Invented view', returnedtypecode: 'account' });
      (tables.systemform ??= []).push({ formid: id(2), name: 'Invented form', objecttypecode: 'account' });
      (tables.workflow ??= []).push({ workflowid: id(3), name: 'Invented flow', category: 5 });
    });
    const appId = async (name) => {
      const app = { name, uniquename: `x_${name}`, webresourceid: '7a000000-0000-4000-8000-000000000001' };
      const created = await request('admin', 'POST', 'appmodules', app);
      assert.equal(created.status, 201, created.text);
      return created.json.appmoduleid;
    };
    const [first, second] = [await appId('first'), await appId('second')];
    const send = async (message, AppId, Components) => {
      const answer = await request('admin', 'POST', message, { AppId, Components });
      assert.equal(answer.status, 204, `${message}: ${answer.text}`);
    };
    const components = async (app) =>
      (await request('admin', 'GET', `RetrieveAppComponents(AppModuleId=${app})`)).json.value.map(
        (row) => row.objectid,
      );
    const every = references.map(([, reference]) => reference);
    for (const app of [first, second]) await send('AddAppComponents', app, every);
    assert.equal((await components(first)).length, 3);
    for (const [index, [what, reference]] of references.entries()) {
      await send('RemoveAppComponents', first, [reference]);
      assert.deepEqual((await components(first)).sort(), [1, 2, 3].slice(index + 1).map(id), what);
    }
    assert.equal((await components(second)).length, 3, 'the other app keeps its components');

    // The reference shape {"@odata.id"}, a component of another type with that id, and a plain objectid.
    await send('RemoveAppComponents', second, [{ '@odata.id': `savedqueries(${id(1)})` }]);
    await send('RemoveAppComponents', second, [{ ...typed('savedquery'), savedqueryid: id(2) }]);
    assert.deepEqual((await components(second)).sort(), [2, 3].map(id));
    await send('RemoveAppComponents', second, [{ objectid: id(2) }]);
    assert.deepEqual((await components(second)).sort(), [id(3)]);
  });
});
