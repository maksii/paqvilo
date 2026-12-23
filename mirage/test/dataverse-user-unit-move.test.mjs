// @test-kind observation: live recordings of 2026-12-23 (two agreeing timed runs, fresh rows, all organization settings on default): SetBusinessSystemUser with DoNotMoveAllRecords, the state before the system job that refreshes the business unit of the rows, and the state after it
// Tables, people and units are invented; loopback only. The scheduler is manual, so the state between the move and the job holds.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CRM, startOrderPeople } from './support/order-access.mjs';

const refId = (value) => value?.id ?? value;
const DEFAULT_A = '44444444-4444-4444-8444-4444444444a1',
  DEFAULT_B = '44444444-4444-4444-8444-4444444444b1';

/** Units A and B with a Local role each. `ann` is in A, owns two rows and holds the role of A; `cal` stays in A. */
async function startUnits() {
  const org = await startOrderPeople(['admin', 'ann', 'cal', 'dee'], { manual: true });
  const [A, B] = [await org.unit('A'), await org.unit('B')];
  const settle = () => org.store.scheduler.runDue();
  const move = async (who, unit, DoNotMoveAllRecords = true) => {
    const answer = await org.call('admin', 'POST', `systemusers(${org.uid[who]})/${CRM}.SetBusinessSystemUser`, {
      BusinessUnit: { '@odata.type': `${CRM}.businessunit`, businessunitid: unit },
      ReassignPrincipal: { '@odata.type': `${CRM}.systemuser`, systemuserid: org.uid[who] },
      DoNotMoveAllRecords,
    });
    assert.equal(answer.status, 204, JSON.stringify(answer.body));
  };
  for (const who of ['ann', 'cal']) await move(who, A);
  await move('dee', B);
  await settle();
  const roleA = await org.role('Orders of A', 'Local', { in: A });
  const roleB = await org.role('Orders of B', 'Local', { in: B });
  for (const who of ['ann', 'cal']) await org.assign(who, roleA);
  await org.assign('dee', roleB);
  const mine = `systemusers(${org.uid.ann})`;
  const rows = [await org.order('one', mine), await org.order('two', mine)];
  const stored = (id) => org.store.state.tables.x_order.find((row) => row.x_orderid === id);
  const unitOf = (id) => refId(stored(id).owningbusinessunit);
  const get = (who, id) => org.call(who, 'GET', `x_orders(${id})?$select=x_name`);
  const teamsOf = (who) =>
    org.store.state.tables.teammembership
      .filter((row) => refId(row.systemuserid) === org.uid[who])
      .map((row) => refId(row.teamid))
      .sort();
  const jobs = () => org.store.state.tables.asyncoperation.filter((row) => row.operationtype === 95);
  return { ...org, A, B, roleA, roleB, rows, mine, move, settle, stored, unitOf, get, teamsOf, jobs };
}

describe('a user who moves to another business unit', () => {
  let org;
  let friends;
  let stamps;
  before(async () => {
    org = await startUnits();
    friends = await org.team('Friends', ['ann'], null, org.A);
    // The default teams, which the platform keeps for every unit.
    const unit = (id) => ({ id, logical_name: 'businessunit' });
    await org.store.transact(() => {
      org.store.state.tables.team.push(
        { teamid: DEFAULT_A, name: 'A', teamtype: 0, isdefault: true, businessunitid: unit(org.A) },
        { teamid: DEFAULT_B, name: 'B', teamtype: 0, isdefault: true, businessunitid: unit(org.B) },
      );
      org.store.state.tables.teammembership.push({
        teammembershipid: '44444444-4444-4444-8444-4444444444c1',
        teamid: { id: DEFAULT_A, logical_name: 'team' },
        systemuserid: { id: org.uid.ann, logical_name: 'systemuser' },
      });
      // An earlier time than any the job could write.
      for (const id of org.rows) org.stored(id).modifiedon = '2026-01-01T00:00:00Z';
    });
    stamps = org.rows.map((id) => ({ ...org.stored(id) }));
    await org.move('ann', org.B);
  });
  after(() => org?.close());

  test('loses every direct role and the default team of the old unit at once, and keeps its other teams', () => {
    const { systemuser, systemuserroles } = org.store.state.tables;
    assert.equal(refId(systemuser.find((row) => row.systemuserid === org.uid.ann).businessunitid), org.B);
    assert.deepEqual(
      systemuserroles.filter((row) => refId(row.systemuserid) === org.uid.ann),
      [],
    );
    assert.deepEqual(org.teamsOf('ann'), [DEFAULT_B, friends].sort());
  });

  test('is refused by privilege while it has no role', async () => {
    for (const answer of [await org.call('ann', 'GET', 'x_orders'), await org.get('ann', org.rows[0])]) {
      assert.equal(answer.status, 403);
      assert.equal(answer.body.error.code, '0x80040220');
      const { message } = answer.body.error;
      assert.ok(
        message.startsWith(`Principal user (Id=${org.uid.ann}, type=8, roleCount=0, privilegeCount=0, `),
        message,
      );
      assert.match(
        message,
        /, is missing prvReadx_order privilege \(Id=[0-9a-f-]{36}\) on OTC=\d+ for entity 'x_order' /,
      );
      const end =
        `(LocalizedName='x order'). context.Caller=${org.uid.ann}. ` +
        'Consider adding missed privilege to one of the principal (user/team) roles.';
      assert.ok(message.endsWith(end), message);
    }
  });

  test('holds no role of the old unit any more', async () => {
    const link = { '@odata.id': `${org.api.origin}/api/data/v9.2/roles(${org.roleA})` };
    const answer = await org.call('admin', 'POST', `${org.mine}/systemuserroles_association/$ref`, link);
    assert.equal(answer.status, 400);
    assert.equal(answer.body.error.code, '0x80041409');
    assert.equal(
      answer.body.error.message,
      "Cannot associate security role because the security role's Business Unit is not the same as the user's Business Unit. " +
        `Details: userid=${org.uid.ann}, userBU=${org.B}, roleId=${org.roleA}, roleBU=${org.A}`,
    );
  });

  test('reads its rows by id but not in a list until the job has run', async () => {
    await org.assign('ann', org.roleB);
    const filtered = async () =>
      (await org.call('ann', 'GET', "x_orders?$select=x_name&$filter=x_name eq 'one'")).body.value.length;
    for (const id of org.rows) {
      assert.equal(org.unitOf(id), org.A);
      assert.equal((await org.get('ann', id)).status, 200);
    }
    assert.deepEqual(await org.list('ann'), []);
    assert.equal(await filtered(), 0);
    const waiting = org.jobs().at(-1);
    assert.equal(waiting.name, 'Update business unit for all records to Owner Business Unit');
    assert.equal(waiting.statecode, 0);

    await org.settle();
    assert.deepEqual(await org.list('ann'), ['one', 'two']);
    assert.equal(await filtered(), 1);
    org.rows.forEach((id, index) => {
      const { versionnumber, owningbusinessunit, ...rest } = org.stored(id);
      const { versionnumber: earlier, owningbusinessunit: left, ...same } = stamps[index];
      assert.deepEqual([refId(left), refId(owningbusinessunit)], [org.A, org.B]);
      assert.ok(Number(versionnumber) > Number(earlier));
      assert.deepEqual(rest, same, 'nothing but the unit and the version changes, modifiedon included');
    });
  });

  // @test-kind unproven: one recorded run only: colleagues reach the rows by the unit the job wrote
  test('leaves its rows to the colleagues of the new unit', async () => {
    const [id] = org.rows;
    assert.deepEqual(await org.list('cal'), []);
    assert.equal((await org.get('cal', id)).status, 403);
    assert.deepEqual(await org.list('dee'), ['one', 'two']);
    assert.equal((await org.get('dee', id)).status, 200);
  });

  test('works on its rows and on those of its unit, and is told the level for a row of another unit', async () => {
    const [one, two] = org.rows;
    assert.ok((await org.call('ann', 'PATCH', `x_orders(${one})`, { x_name: 'uno' })).status < 300);
    assert.equal((await org.call('ann', 'DELETE', `x_orders(${two})`)).status, 204);
    const crew = async (name, unit) => {
      const role = await org.role(`Crew of ${name}`, 'Basic', { in: unit });
      return org.order(`crew of ${name}`, `teams(${await org.team(`Crew of ${name}`, [], role, unit)})`);
    };
    assert.equal((await org.get('ann', await crew('B', org.B))).status, 200);
    const refused = await org.get('ann', await crew('A', org.A));
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, '0x80048306');
    const [text, details] = refused.body.error.message.split(' More details: ');
    assert.match(text, /assigning a role with the level ParentBusinesUnitLevel to the user or team\./);
    assert.equal(JSON.parse(details).MinimumDepth, 2);
  });
});

describe('the job that refreshes the business unit of the rows', () => {
  let org;
  before(async () => {
    org = await startUnits();
  });
  after(() => org?.close());

  test('runs for a user without a role too', async () => {
    await org.move('ann', org.B);
    assert.deepEqual(org.rows.map(org.unitOf), [org.A, org.A]);
    await org.settle();
    assert.deepEqual(org.rows.map(org.unitOf), [org.B, org.B]);
    assert.equal(org.jobs().at(-1).statuscode, 30);
    assert.equal(await org.list('ann'), 403);
  });

  // @test-kind unproven: one recorded run only: an ordinary update of the unit moves the rows as the message does
  test('follows an ordinary update of the business unit', async () => {
    const bind = { 'businessunitid@odata.bind': `/businessunits(${org.A})` };
    assert.deepEqual(org.rows.map(org.unitOf), [org.B, org.B]);
    await org.must('PATCH', org.mine, bind);
    await org.settle();
    assert.deepEqual(org.rows.map(org.unitOf), [org.A, org.A]);
  });

  // @test-kind contract: Learn "Ownership-based security in Microsoft Dataverse" and "Create or edit business units": with record ownership across business units a role of another unit can be assigned, and AlwaysMoveRecordToOwnerBusinessUnit false keeps the unit of the rows
  test('follows the settings of record ownership across business units', async () => {
    await org.store.transact(() => {
      org.store.state.tables.organization[0].orgdborgsettings =
        '<OrgSettings><EnableOwnershipAcrossBusinessUnits>true</EnableOwnershipAcrossBusinessUnits>' +
        '<AlwaysMoveRecordToOwnerBusinessUnit>false</AlwaysMoveRecordToOwnerBusinessUnit></OrgSettings>';
    });
    await org.assign('dee', org.roleA);
    const held = org.store.state.tables.systemuserroles.filter((row) => refId(row.systemuserid) === org.uid.dee);
    assert.deepEqual(held.map((row) => refId(row.roleid)).sort(), [org.roleA, org.roleB].sort());
    const started = org.jobs().length;
    await org.move('ann', org.B);
    await org.settle();
    assert.equal(org.jobs().length, started);
    assert.deepEqual(org.rows.map(org.unitOf), [org.A, org.A]);
  });
});

// @test-kind contract: mirage/docs/dataverse-api.md: Paqvilo's own restart; recorded is only that the rows of a moved user end in the new unit
test('a restart runs the unfinished job of a move again, on its own row', async (t) => {
  const names = ['admin', 'ann', 'cal', 'dee'];
  const jobOf = (org) => org.store.state.tables.asyncoperation.filter((row) => row.operationtype === 95).at(-1);
  // How the stop left the job, how it ends after the restart, and whether the rows have moved then.
  const stops = {
    'before it began': [{}, 30, true],
    'while it ran': [{ statecode: 2, statuscode: 20, startedon: '2026-01-01T00:00:00Z' }, 30, true],
    'while a cancel waited for it': [{ statecode: 2, statuscode: 22 }, 32, false],
  };
  for (const [name, [left, statuscode, moved]] of Object.entries(stops)) {
    const first = await startUnits();
    ownedFixture(t).add(() => first.close());
    await first.move('ann', first.B);
    const job = { ...Object.assign(jobOf(first), left) };
    assert.deepEqual(first.rows.map(first.unitOf), [first.A, first.A]);
    // The process stops here: the task of the job is gone, its row is saved.
    const saved = first.store.snapshot();
    const org = await startOrderPeople(names, { manual: true, saved });
    ownedFixture(t).add(() => org.close());
    const jobs = org.store.state.tables.asyncoperation.length;
    await org.store.scheduler.runDue();
    const units = org.store.state.tables.x_order.map((row) => refId(row.owningbusinessunit));
    assert.deepEqual(units, moved ? [first.B, first.B] : [first.A, first.A], name);
    assert.equal(org.store.state.tables.asyncoperation.length, jobs, name);
    const ended = jobOf(org);
    assert.deepEqual(
      [ended.asyncoperationid, ended.statecode, ended.statuscode],
      [job.asyncoperationid, 3, statuscode],
    );
    assert.ok(ended.completedon, name);
    // What the row keeps for a restart is not shown.
    const read = await org.must('GET', `asyncoperations(${ended.asyncoperationid})`);
    assert.equal('savedwork' in read, false);
    assert.equal(read.name, job.name);
    if (moved) {
      await org.assign('ann', first.roleB);
      assert.deepEqual(await org.list('ann'), ['one', 'two'], name);
      const versions = () => org.store.state.tables.x_order.map((row) => row.versionnumber);
      const before = versions();
      const again = await startOrderPeople(names, { manual: true, saved: org.store.snapshot() });
      ownedFixture(t).add(() => again.close());
      await again.store.scheduler.runDue();
      assert.deepEqual(
        again.store.state.tables.x_order.map((row) => row.versionnumber),
        before,
        'a finished job rests',
      );
    }
  }
});
