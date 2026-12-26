// @test-kind contract: the activitypointer view is Paqvilo's designed projection; no native capture is cited
// The activitypointer view through the Dataverse Web API: rows from the activity tables with activitytypecode, $filter,
// a by-id read, refused writes, and a Basic User who does not see another user's task.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const ADMIN_APP = '22222222-2222-2222-2222-222222222222';
const BASIC_APP = '33333333-3333-3333-3333-333333333333';
const NOROLE_APP = '44444444-4444-4444-4444-444444444444';
const SECRET_VAR = 'PAQVILO_ACTIVITYPOINTER_TEST_SECRET';
const API = '/api/data/v9.2/';

async function start() {
  process.env[SECRET_VAR] = 'activitypointer-test-secret';
  const store = await new DataStore({ state: emptyState() }).init();
  const settings = dataverseSettings({
    enabled: true,
    applications: [
      {
        appId: ADMIN_APP,
        displayName: 'Admin client',
        secretEnvironmentVariable: SECRET_VAR,
        roles: ['System Administrator'],
      },
      { appId: BASIC_APP, displayName: 'Basic client', secretEnvironmentVariable: SECRET_VAR, roles: ['Basic User'] },
      { appId: NOROLE_APP, displayName: 'No-role client', secretEnvironmentVariable: SECRET_VAR, roles: [] },
    ],
  });
  const api = await startDataverseApi({ store, change: (fn) => fn(), settings, log: () => {} });
  const clientFor = async (appId) => {
    const response = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: appId,
        client_secret: process.env[SECRET_VAR],
        scope: `${api.origin}/.default`,
      }),
    });
    const headers = { authorization: `Bearer ${(await response.json()).access_token}` };
    return (path, init = {}) =>
      fetch(`${api.origin}${API}${path}`, {
        ...init,
        headers: {
          ...headers,
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(init.headers ?? {}),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
  };
  return {
    origin: api.origin,
    store,
    metadata: api.organization.metadata,
    admin: await clientFor(ADMIN_APP),
    basic: await clientFor(BASIC_APP),
    noRole: await clientFor(NOROLE_APP),
    async close() {
      delete process.env[SECRET_VAR];
      await api.close();
    },
  };
}

const idOf = (response) => /\(([0-9a-f-]{36})\)/i.exec(response.headers.get('OData-EntityId') ?? '')?.[1].toLowerCase();

describe('activitypointer view', () => {
  let dv;
  let taskId;
  let emailId;
  let basicTaskId;

  before(async () => {
    dv = await start();
    const task = await dv.admin('tasks', { method: 'POST', body: { subject: 'Quarterly review' } });
    assert.equal(task.status, 204);
    taskId = idOf(task);
    const email = await dv.admin('emails', { method: 'POST', body: { subject: 'Kickoff note' } });
    assert.equal(email.status, 204);
    emailId = idOf(email);
    const own = await dv.basic('tasks', { method: 'POST', body: { subject: 'Basic follow-up' } });
    assert.equal(own.status, 204);
    basicTaskId = idOf(own);
  });

  after(() => dv?.close());

  const idsOf = (body) => body.value.map((row) => row.activityid.toLowerCase());

  it('lists the task and the email with activitytypecode set to their table', async () => {
    const response = await dv.admin('activitypointers');
    assert.equal(response.status, 200);
    const rows = new Map((await response.json()).value.map((row) => [row.activityid.toLowerCase(), row]));
    assert.equal(rows.get(taskId).activitytypecode, 'task');
    assert.equal(rows.get(taskId).subject, 'Quarterly review');
    assert.equal(rows.get(emailId).activitytypecode, 'email');
  });

  // @test-kind observation: live cov-odata-query activity.pointer.paged and cov9-writes/1797673579065
  // writes.r9-task-create-regarding-contact.pointers: each row of the view carries the @odata.type of its activity table
  it('filters on subject and on activitytypecode across the tables', async () => {
    const bySubject = await dv.admin(
      `activitypointers?${new URLSearchParams({ $filter: "subject eq 'Kickoff note'", $select: 'subject,activitytypecode' })}`,
    );
    const subjectBody = await bySubject.json();
    assert.equal(bySubject.status, 200);
    assert.equal(subjectBody.value.length, 1);
    assert.equal(subjectBody.value[0].activitytypecode, 'email');
    assert.deepEqual(
      Object.keys(subjectBody.value[0]).sort(),
      ['@odata.etag', '@odata.type', 'activitytypecode', 'activityid', 'subject'].sort(),
    );
    assert.equal(subjectBody.value[0]['@odata.type'], '#Microsoft.Dynamics.CRM.email');

    const byType = await dv.admin(
      `activitypointers?${new URLSearchParams({ $filter: "activitytypecode eq 'task'", $count: 'true' })}`,
    );
    const typeBody = await byType.json();
    assert.equal(typeBody['@odata.count'], 2);
    assert.deepEqual(idsOf(typeBody).sort(), [taskId, basicTaskId].sort());
  });

  // @test-kind observation: cov14-pointer-owned/1797787420127 pointer.r14.follow.same, .changed and .none
  it('resumes after the same activity when a different page size changes the remaining $top', async () => {
    const path = "activitypointers?$select=activityid&$orderby=activityid&$top=3&$filter=subject%20ne%20'Excluded'";
    const page = async (url, size) => {
      const response = await dv.admin(url, { headers: size ? { Prefer: 'odata.maxpagesize=' + size } : {} });
      assert.equal(response.status, 200);
      return response.json();
    };
    const expected = idsOf(await page(path));
    assert.equal(expected.length, 3);
    const first = await page(path, 1);
    assert.deepEqual(idsOf(first), expected.slice(0, 1));
    const next = first['@odata.nextLink'].slice((dv.origin + API).length);
    const same = await page(next, 1);
    assert.deepEqual(idsOf(same), expected.slice(1, 2));
    assert.ok(same['@odata.nextLink']);
    const changed = await page(next, 2);
    assert.deepEqual(idsOf(changed), expected.slice(1, 2));
    assert.equal(changed['@odata.nextLink'], undefined);
    const without = await page(next);
    assert.deepEqual(idsOf(without), expected.slice(1));
    assert.equal(without['@odata.nextLink'], undefined);
    assert.ok(next.startsWith(path + '&$skiptoken='));
  });

  it('reads one activity by id from whichever table holds it', async () => {
    const response = await dv.admin(`activitypointers(${taskId})`);
    assert.equal(response.status, 200);
    const row = await response.json();
    assert.equal(row.activitytypecode, 'task');
    assert.equal(row.activityid.toLowerCase(), taskId);
  });

  // @test-kind observation: live cov6-writes/1797653103584 writes.r6-activitypointer-write-refusal (.patch, .post) names the
  // message the platform has no processor for, with 0x80040800
  it('refuses every write to activitypointers with a 400', async () => {
    const writes = [
      ['POST', 'activitypointers', { subject: 'New' }, 'Create'],
      ['PATCH', `activitypointers(${taskId})`, { subject: 'Changed' }, 'Update'],
      ['PATCH', 'activitypointers(6b000000-0000-4000-8000-000000000001)', { subject: 'New' }, 'Create'],
      ['DELETE', `activitypointers(${taskId})`, undefined, 'Delete'],
    ];
    for (const [method, path, body, message] of writes) {
      const response = await dv.admin(path, { method, body });
      assert.equal(response.status, 400, `${method} ${path}`);
      assert.deepEqual((await response.json()).error, {
        code: '0x80040800',
        message: `The '${message}' method does not support entities of type 'activitypointer'. MessageProcessorCache returned MessageProcessor.Empty. `,
      });
    }
    const kept = await dv.admin(`tasks(${taskId})`);
    assert.equal((await kept.json()).subject, 'Quarterly review');
  });

  it('shows a Basic User only the rows they may read', async () => {
    const response = await dv.basic('activitypointers');
    assert.equal(response.status, 200);
    const ids = idsOf(await response.json());
    assert.ok(ids.includes(basicTaskId));
    assert.ok(!ids.includes(taskId), "another user's task stays hidden");
    assert.ok(!ids.includes(emailId), "another user's email stays hidden");
    // A by-id read answers as the source table does: the row exists, the Basic User may not read it.
    const hidden = await dv.basic(`activitypointers(${taskId})`);
    const direct = await dv.basic(`tasks(${taskId})`);
    assert.equal(hidden.status, direct.status);
    assert.equal(hidden.status, 403);
  });
});

describe('activitypointer by-id reads and privilege', () => {
  let dv;
  let taskId;

  before(async () => {
    dv = await start();
    const task = await dv.admin('tasks', { method: 'POST', body: { subject: 'Quarterly review' } });
    assert.equal(task.status, 204);
    taskId = idOf(task);
  });

  after(() => dv?.close());

  // @test-kind security: a caller without the Activity read privilege cannot read the collection or a row
  it('refuses a caller without the Activity read privilege with the standard privilege error, for the collection and a row', async () => {
    const collection = await dv.noRole('activitypointers');
    assert.equal(collection.status, 403);
    assert.match((await collection.json()).error.message, /prvReadActivity/);
    assert.equal((await dv.noRole(`activitypointers(${taskId})`)).status, 403);
  });

  it('answers a property and its $value from the table that holds the row, with the activitypointers context', async () => {
    const property = await dv.admin(`activitypointers(${taskId})/subject`);
    assert.equal(property.status, 200);
    const body = await property.json();
    assert.equal(body.value, 'Quarterly review');
    assert.match(body['@odata.context'], /#activitypointers/);
    const raw = await dv.admin(`activitypointers(${taskId})/subject/$value`);
    assert.equal(raw.status, 200);
    assert.equal(await raw.text(), 'Quarterly review');
  });

  it("answers $expand on a row by id by delegating to the table: the same answer as the table's own read, and a missing id is a 404", async () => {
    // Every table has the implicit createdby navigation; the view must give the table's answer, apart from its context URL.
    const query = '$select=subject&$expand=createdby($select=fullname)';
    const viaView = await dv.admin(`activitypointers(${taskId})?${query}`);
    const viaTable = await dv.admin(`tasks(${taskId})?${query}`);
    assert.equal(viaView.status, viaTable.status);
    const { '@odata.context': viewContext, ...viewBody } = await viaView.json();
    const { '@odata.context': tableContext, ...tableBody } = await viaTable.json();
    assert.match(viewContext, /#activitypointers\(subject,createdby\(fullname\)\)\/\$entity$/);
    assert.match(tableContext, /#tasks\(subject,createdby\(fullname\)\)\/\$entity$/);
    assert.deepEqual(viewBody, tableBody);
    assert.equal(
      (await dv.admin('activitypointers(00000000-0000-4000-8000-00000000dead)?$expand=createdby')).status,
      404,
    );
  });
});

describe('activitypointer union past one page', () => {
  const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  // @test-kind observation: cov15-pointer/1797787732689 t3s2, t5s2 and t0s2 before and after deleting the cookie row
  it('continues in activity id order after a deleted cursor and respects the new size against $top', async (t) => {
    const dv = await start();
    t.after(() => dv.close());
    const tasks = (dv.store.state.tables.task ??= []);
    for (let i = 1; i <= 8; i++) tasks.push({ activityid: guid(i), taskid: guid(i), subject: 'Meeting' });
    const read = async (path, size) => {
      const response = await dv.admin(path, { headers: { Prefer: 'odata.maxpagesize=' + size } });
      assert.equal(response.status, 200);
      const top = new URL(path, dv.origin).searchParams.get('$top');
      assert.equal(
        response.headers.get('preference-applied'),
        top && size >= Number(top) ? null : 'odata.maxpagesize=' + size,
      );
      return response.json();
    };
    async function first(top) {
      const path = 'activitypointers?$select=activityid&$orderby=activityid';
      const page = await read(top ? path + '&$top=' + top : path, 2);
      assert.deepEqual(
        page.value.map((row) => row.activityid),
        [guid(1), guid(2)],
      );
      return page['@odata.nextLink'].slice((dv.origin + API).length);
    }
    const three = await first(3);
    const five = await first(5);
    const all = await first();
    async function check(link, size, expected, more = false) {
      const page = await read(link, size);
      assert.deepEqual(
        page.value.map((row) => row.activityid),
        expected.map(guid),
      );
      assert.equal(Boolean(page['@odata.nextLink']), more);
    }
    async function follow() {
      await check(three, 2, [3]);
      await check(three, 3, [3, 4, 5]);
      await check(three, 5000, [3, 4, 5]);
      await check(five, 3, [3, 4]);
      await check(all, 2, [3, 4], true);
    }
    await follow();
    assert.equal((await dv.admin(`tasks(${guid(2)})`, { method: 'DELETE' })).status, 204);
    await follow();
  });

  it(
    "follows each source's nextLink, so the union holds every row past 5000 and the count is exact",
    // Hang guard only: the union case builds and serialises a page of 5000 rows out of 5005.
    { timeout: SCENARIO_HANG_GUARD_MS },
    unionPastOnePage,
  );
  async function unionPastOnePage() {
    const dv = await start();
    try {
      const recordFields = dv.metadata.recordFields;
      let fieldReads = 0;
      dv.metadata.recordFields = function (logical, options) {
        if (logical === 'task') fieldReads++;
        return recordFields.call(this, logical, options);
      };
      const tasks = (dv.store.state.tables.task ??= []);
      for (let i = 1; i <= 5005; i++) tasks.push({ activityid: guid(i), taskid: guid(i), subject: `bulk ${i}` });
      const first = await (await dv.admin('activitypointers?$count=true')).json();
      assert.equal(first.value.length, 5000);
      assert.ok(fieldReads < 50, `Metadata is derived per page, not per field/row (${fieldReads} reads)`);
      assert.equal(first['@odata.count'], 5005);
      assert.ok(first['@odata.nextLink'], 'a second page is linked');
      const next = first['@odata.nextLink'].slice(`${dv.origin}${API}`.length);
      const second = await (await dv.admin(next)).json();
      assert.equal(second.value.length, 5);
      const ids = new Set([...first.value, ...second.value].map((row) => row.activityid.toLowerCase()));
      assert.equal(ids.size, 5005);
      assert.equal(second['@odata.nextLink'], undefined);
    } finally {
      await dv.close();
    }
  }

  it('refreshes projected definitions between requests instead of retaining a previous page cache', async () => {
    const dv = await start();
    try {
      const id = guid(1);
      (dv.store.state.tables.task ??= []).push({ activityid: id, taskid: id, subject: 'Metadata refresh' });
      const recordFields = dv.metadata.recordFields;
      let extra = false;
      dv.metadata.recordFields = function (logical, options) {
        const fields = recordFields.call(this, logical, options);
        return logical === 'task' && extra ? { ...fields, exa_projectionprobe: { dataverseType: 'string' } } : fields;
      };
      const read = async () => (await (await dv.admin('tasks')).json()).value[0];
      assert.equal(Object.hasOwn(await read(), 'exa_projectionprobe'), false);
      extra = true;
      assert.equal((await read()).exa_projectionprobe, null);
      extra = false;
      assert.equal(Object.hasOwn(await read(), 'exa_projectionprobe'), false);
    } finally {
      await dv.close();
    }
  });

  // @test-kind observation: live cov-odata-query activity.pointer.paged and cov9-writes/1797673579065
  // writes.r9-task-create-regarding-contact.pointers (no Prefer): a view row carries its @odata.type, asked or not
  it('answers @odata.etag on every row as the table does, equal to the table row etag, and adds annotations only when asked', async () => {
    const dv = await start();
    try {
      const id = guid(2);
      (dv.store.state.tables.task ??= []).push({
        activityid: id,
        taskid: id,
        subject: 'Annotated',
        scheduledend: '2026-03-01T10:00:00Z',
      });
      const query = '$select=subject,scheduledend';
      const plain = await dv.admin(`activitypointers?${query}`);
      assert.equal(plain.headers.get('Preference-Applied'), null);
      const plainRows = (await plain.json()).value;
      const tableRows = (await (await dv.admin(`tasks?${query}`)).json()).value;
      const tableEtags = new Map(tableRows.map((row) => [row.activityid.toLowerCase(), row['@odata.etag']]));
      assert.ok(plainRows.length > 0);
      for (const row of plainRows) {
        assert.match(row['@odata.etag'], /^W\/"\d+"$/);
        assert.equal(row['@odata.etag'], tableEtags.get(row.activityid.toLowerCase()));
        assert.deepEqual(
          Object.keys(row).filter((key) => key.includes('@') && key !== '@odata.etag'),
          ['@odata.type'],
        );
        assert.equal(row['@odata.type'], '#Microsoft.Dynamics.CRM.task');
      }
      const headers = { prefer: 'odata.include-annotations="*"' };
      const view = await dv.admin(`activitypointers?${query}`, { headers });
      const table = await dv.admin(`tasks?${query}`, { headers });
      assert.equal(view.headers.get('Preference-Applied'), 'odata.include-annotations="*"');
      const viewRow = (await view.json()).value[0];
      const tableRow = (await table.json()).value[0];
      assert.equal(viewRow['@odata.etag'], tableRow['@odata.etag']);
      assert.ok(viewRow['scheduledend@OData.Community.Display.V1.FormattedValue']);
      const annotationsOf = (row) =>
        Object.keys(row)
          .filter((key) => key.includes('@'))
          .sort();
      assert.deepEqual(annotationsOf(viewRow), [...annotationsOf(tableRow), '@odata.type'].sort());
    } finally {
      await dv.close();
    }
  });
});
