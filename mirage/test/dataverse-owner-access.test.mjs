// @test-kind security: ownership by the user or one of its teams admits a row at every depth of a role of its own, and a manager reaches the rows that a report owns
// Row access through ownership: member inheritance of team roles, rows outside the user's business unit and the manager
// hierarchy. Microsoft Learn states the rules in "How access to a record is determined", "Security roles and privileges" and
// "Hierarchy security". Invented tables, applications and loopback only.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CRM, startOrderPeople } from './support/order-access.mjs';

const PEOPLE = ['admin', 'ann', 'bob', 'cal', 'dee', 'eve', 'delegate'];

describe('a Basic role that a user holds only through a team', () => {
  let org;
  let sales;
  let salesRole;
  let helpers;
  before(async () => {
    org = await startOrderPeople(PEOPLE);
    salesRole = await org.role('Sales orders', 'Basic');
    sales = await org.team('Sales', ['ann'], salesRole);
    const reader = await org.role('Team readers', 'Basic', { rights: ['Read'], isinherited: 0 });
    helpers = await org.team('Helpers', ['ann', 'bob'], reader);
    await org.assign('delegate', await org.role('Delegate', 'Global', { extra: ['prvActOnBehalfOfAnotherUser'] }));
  });
  after(() => org?.close());

  test('reaches the rows that the member creates or owns', async () => {
    const created = await org.call('ann', 'POST', 'x_orders', { x_name: 'created by ann' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const row = `x_orders(${created.body.x_orderid})`;
    assert.equal((await org.call('ann', 'GET', row)).status, 200);
    assert.ok((await org.call('ann', 'PATCH', row, { x_name: 'renamed by ann' })).status < 300);
    assert.match(
      await org.access(`systemusers(${org.uid.ann})`, created.body.x_orderid),
      /ReadAccess.*WriteAccess|WriteAccess.*ReadAccess/,
    );
    assert.equal((await org.call('ann', 'DELETE', row)).status, 204);
  });

  test('reaches rows of the member and of its teams in lists, and no row of a stranger', async () => {
    await org.order('ann', `systemusers(${org.uid.ann})`);
    await org.order('sales', `teams(${sales})`);
    const shared = await org.order('helpers', `teams(${helpers})`);
    const stranger = await org.order('stranger', `systemusers(${org.uid.bob})`);
    // Each team's rows come from the role of that team.
    assert.deepEqual(await org.list('ann'), ['ann', 'helpers', 'sales']);
    assert.equal((await org.call('ann', 'GET', `x_orders(${stranger})`)).status, 403);
    assert.equal((await org.call('bob', 'PATCH', `x_orders(${shared})`, { x_name: 'taken' })).status, 403);
    // Impersonation: the rows of the impersonated user that the caller reaches too.
    assert.deepEqual(await org.list('delegate', { MSCRMCallerID: org.uid.ann }), ['ann', 'helpers', 'sales']);
  });

  // @test-kind security+unproven: recorded for a member of one team (2026-12-23, two runs: its own rows and that team's); for the rows of the member's other teams no recording exists, so the role of the first team does not reach them
  test('reaches no row of another team of the member, whose own role decides', async () => {
    const other = await org.team('Others', ['ann'], await org.role('Other readers', 'Basic', { rights: ['Read'] }));
    const row = await org.order('others', `teams(${other})`);
    const path = `x_orders(${row})`;
    const statuses = async () => {
      const answers = [];
      for (const [method, body] of [['GET'], ['PATCH', { x_name: 'others' }], ['DELETE']])
        answers.push((await org.call('ann', method, path, body)).status);
      return answers;
    };
    // The other team's role reads, and gives nothing else.
    assert.deepEqual(await statuses(), [200, 403, 403]);
    const create = { x_name: 'new', 'ownerid@odata.bind': `/teams(${other})` };
    assert.equal((await org.call('ann', 'POST', 'x_orders', create)).status, 403);
    const roles = (await org.must('GET', `teams(${other})/teamroles_association?$select=roleid`)).value;
    await org.must('DELETE', `teams(${other})/teamroles_association(${roles[0].roleid})/$ref`);
    assert.deepEqual(await statuses(), [403, 403, 403]);
    assert.ok(!(await org.list('ann')).includes('others'));
    assert.doesNotMatch(await org.access(`systemusers(${org.uid.ann})`, row), /ReadAccess|WriteAccess|DeleteAccess/);
    // A role of ann's own at Basic reaches the rows of every team of ann.
    const own = await org.role('Own orders', 'Basic', { rights: ['Read'] });
    await org.assign('ann', own);
    assert.deepEqual(await statuses(), [200, 403, 403]);
    await org.must('DELETE', `systemusers(${org.uid.ann})/systemuserroles_association(${own})/$ref`);
    await org.must('DELETE', path);
  });

  test('gives the team itself no row of a member', async () => {
    const own = await org.order('own of ann', `systemusers(${org.uid.ann})`);
    assert.doesNotMatch(await org.access(`teams(${sales})`, own), /ReadAccess|WriteAccess/);
  });

  test('keeps to the rows of the team when the role grants team privileges only', async () => {
    await org.must('PATCH', `roles(${salesRole})`, { isinherited: 0 });
    assert.deepEqual(await org.list('ann'), ['helpers', 'sales']);
    await org.must('PATCH', `roles(${salesRole})`, { isinherited: 1 });
  });
});

describe('a Local or Deep role', () => {
  let org;
  before(async () => {
    org = await startOrderPeople(PEOPLE);
  });
  after(() => org?.close());

  test('reaches rows that the user or one of its teams owns in another business unit', async () => {
    const [north, east, south] = [await org.unit('North'), await org.unit('East'), await org.unit('South')];
    await org.role('Local orders', 'Local', { in: north });
    await org.role('Deep orders', 'Deep', { in: east });
    const before = await org.role('Root orders', 'Local');
    // cal owns a row too, and an owner has to read the table.
    for (const who of ['ann', 'bob', 'cal']) await org.assign(who, before);
    const reader = await org.role('South reader', 'Basic', { rights: ['Read'], in: south });
    const crew = await org.team('South crew', ['ann', 'bob'], reader, south);
    // Each user moves to a unit of its own; the move takes their direct roles away, and their rows follow in a system job.
    for (const [who, unit] of [
      ['ann', north],
      ['bob', east],
    ]) {
      await org.order(`own of ${who}`, `systemusers(${org.uid[who]})`);
      await org.must('POST', `systemusers(${org.uid[who]})/${CRM}.SetBusinessSystemUser`, {
        BusinessUnit: { '@odata.type': `${CRM}.businessunit`, businessunitid: unit },
        ReassignPrincipal: { '@odata.type': `${CRM}.systemuser`, systemuserid: org.uid[who] },
        DoNotMoveAllRecords: true,
      });
    }
    const roles = (await org.must('GET', "roles?$select=roleid,name&$filter=name eq 'Local orders'")).value;
    await org.assign('ann', roles[0].roleid);
    const deep = (await org.must('GET', "roles?$select=roleid,name&$filter=name eq 'Deep orders'")).value;
    await org.assign('bob', deep[0].roleid);
    const crewRow = await org.order('crew', `teams(${crew})`);
    const stranger = await org.order('stranger in the root unit', `systemusers(${org.uid.cal})`);
    for (const who of ['ann', 'bob']) {
      assert.deepEqual(await org.list(who), ['crew', `own of ${who}`], who);
      // The team's role only reads; the member's own role gives the write.
      assert.ok((await org.call(who, 'PATCH', `x_orders(${crewRow})`, { x_name: 'crew' })).status < 300, who);
      assert.match(await org.access(`systemusers(${org.uid[who]})`, crewRow), /DeleteAccess/, who);
      for (const [method, body] of [['GET'], ['PATCH', { x_name: 'taken' }], ['DELETE']])
        assert.equal((await org.call(who, method, `x_orders(${stranger})`, body)).status, 403, `${who} ${method}`);
    }
  });
});

// @test-kind security+unproven: Microsoft Learn "Hierarchy security"; no recording of the manager hierarchy exists, so a manager reaches only the rows that a report owns, not the documented rows of its teams and shares
describe('the manager hierarchy', () => {
  let org;
  const findings = [];
  let organization;
  const rows = {};
  const manages = (manager, report) =>
    org.must('PATCH', `systemusers(${org.uid[report]})`, {
      'parentsystemuserid@odata.bind': `/systemusers(${org.uid[manager]})`,
    });
  before(async () => {
    org = await startOrderPeople(PEOPLE);
    organization = (await org.must('GET', 'organizations?$select=organizationid')).value[0].organizationid;
    const basic = await org.role('Orders', 'Basic');
    for (const who of ['ann', 'bob', 'cal', 'dee']) await org.assign(who, basic);
    // ann manages bob, bob manages cal.
    await manages('ann', 'bob');
    await manages('bob', 'cal');
    const crew = await org.team('Crew', ['bob'], basic);
    const dee = `systemusers(${org.uid.dee})`;
    rows.own = await org.order('bob', `systemusers(${org.uid.bob})`);
    rows.team = await org.order('crew', `teams(${crew})`);
    rows.read = await org.order('shared with bob to read', dee);
    rows.write = await org.order('shared with crew to write', dee);
    rows.deeper = await org.order('shared with cal to write', dee);
    rows.stranger = await org.order('dee', dee);
    rows.second = await org.order('cal', `systemusers(${org.uid.cal})`);
    await org.share(rows.read, 'systemuser', org.uid.bob, 'ReadAccess');
    await org.share(rows.write, 'team', crew, 'ReadAccess, WriteAccess');
    await org.share(rows.deeper, 'systemuser', org.uid.cal, 'ReadAccess, WriteAccess');
    org.store.onFinding = (finding) => findings.push(finding);
  });
  after(() => org?.close());

  const setModel = (values) => org.must('PATCH', `organizations(${organization})`, values);
  const DIRECT = ['bob'];
  const BELOW = ['bob', 'cal'];

  test('is off until the organization turns it on', async () => {
    assert.deepEqual(await org.list('ann'), []);
    await setModel({ ishierarchicalsecuritymodelenabled: true });
    assert.deepEqual(await org.list('ann'), BELOW);
  });

  test('follows the depth of the organization row', async () => {
    await setModel({ ishierarchicalsecuritymodelenabled: true, maxdepthforhierarchicalsecuritymodel: 1 });
    assert.deepEqual(await org.list('ann'), DIRECT);
    await setModel({ maxdepthforhierarchicalsecuritymodel: 3 });
    assert.deepEqual(await org.list('ann'), BELOW);
  });

  test('gives a manager no row of a team of the report and no shared row, and reads only below a direct report', async () => {
    await setModel({ ishierarchicalsecuritymodelenabled: true, maxdepthforhierarchicalsecuritymodel: 3 });
    const update = async (row, x_name) => (await org.call('ann', 'PATCH', `x_orders(${row})`, { x_name })).status;
    assert.ok((await update(rows.own, 'bob')) < 300);
    for (const name of ['team', 'read', 'write', 'deeper', 'second', 'stranger'])
      assert.equal(await update(rows[name], 'taken'), 403, name);
    const read = async (name) => (await org.call('ann', 'GET', `x_orders(${rows[name]})`)).status;
    for (const name of ['own', 'second']) assert.equal(await read(name), 200, name);
    for (const name of ['team', 'read', 'write', 'deeper', 'stranger']) {
      assert.equal(await read(name), 403, name);
      assert.doesNotMatch(await org.access(`systemusers(${org.uid.ann})`, rows[name]), /ReadAccess|WriteAccess/, name);
    }
    for (const name of ['own', 'team', 'write'])
      assert.equal((await org.call('ann', 'DELETE', `x_orders(${rows[name]})`)).status, 403, name);
  });

  test('says once how it differs from the documentation', () => {
    const [finding, ...more] = findings.filter(({ code }) => code === 'MANAGER_HIERARCHY_OWN_ROWS_ONLY');
    assert.deepEqual(more, []);
    assert.equal(finding.severity, 'warning');
    assert.match(
      finding.message,
      /only the rows that a report owns itself\. .*a team of the report owns .*shared with/,
    );
  });

  test('widens the rows of a privilege that the manager holds, and gives none', async () => {
    await setModel({ ishierarchicalsecuritymodelenabled: true, maxdepthforhierarchicalsecuritymodel: 3 });
    // eve manages dee. Privileges of a team only are none of eve's own.
    await manages('eve', 'dee');
    const teamOnly = await org.role('Team orders', 'Basic', { isinherited: 0 });
    const keepers = await org.team('Keepers', ['eve'], teamOnly);
    await org.order('keepers', `teams(${keepers})`);
    const patch = async () => (await org.call('eve', 'PATCH', `x_orders(${rows.stranger})`, { x_name: 'dee' })).status;
    assert.deepEqual(await org.list('eve'), ['keepers']);
    assert.equal(await patch(), 403);
    // With Read of its own the manager reads the report's rows, and Write takes a Write privilege.
    await org.assign('eve', await org.role('Order readers', 'Basic', { rights: ['Read'] }));
    assert.ok((await org.list('eve')).includes('dee'));
    assert.equal(await patch(), 403);
    assert.doesNotMatch(await org.access(`systemusers(${org.uid.eve})`, rows.stranger), /WriteAccess/);
    await org.assign('eve', await org.role('Order writers', 'Basic', { rights: ['Write'] }));
    assert.ok((await patch()) < 300);
  });

  // The API refuses a manager who is a report already; supplied data can still hold such a cycle.
  test('ends at a cycle of managers', async () => {
    await setModel({ ishierarchicalsecuritymodelenabled: true, maxdepthforhierarchicalsecuritymodel: 50 });
    await org.store.transact(() => {
      const ann = org.store.state.tables.systemuser.find((user) => user.systemuserid === org.uid.ann);
      ann.parentsystemuserid = { id: org.uid.cal, logical_name: 'systemuser' };
    });
    assert.deepEqual(await org.list('ann'), BELOW);
  });

  test('does not apply when the organization uses positions or turns it off', async () => {
    await setModel({ ishierarchicalsecuritymodelenabled: true, usepositionhierarchy: true });
    assert.deepEqual(await org.list('ann'), []);
    await setModel({ usepositionhierarchy: false });
    assert.ok((await org.list('ann')).length > 0);
    await setModel({ ishierarchicalsecuritymodelenabled: false });
    assert.deepEqual(await org.list('ann'), []);
  });
});
